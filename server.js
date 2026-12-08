#!/usr/bin/env node
// ttracker/server.js
//
// Web dashboard for terminal session tracking.
// Replaces the daemon: takes periodic snapshots and serves a UI.
//
// Usage:
//   node server.js              # Start on port 3847
//   node server.js --open       # Start and open browser
//   TT_PORT=8080 node server.js # Custom port
//   TT_INTERVAL=5 node server.js # Snapshot every 5 minutes

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, exec } = require('node:child_process');
const os = require('node:os');

// ─── Constants ───────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.TT_PORT || '3847');
const INTERVAL_MIN = parseInt(process.env.TT_INTERVAL || '10');
const SAFE_MODE = process.env.TT_SAFE_MODE === '1';
const SCRIPT_DIR = __dirname;
const SNAPSHOT_DIR = process.env.TT_DATA_DIR || path.join(SCRIPT_DIR, 'snapshots');
const STATE_FILE = path.join(SNAPSHOT_DIR, 'state.json');
const PID_FILE = path.join(SNAPSHOT_DIR, 'daemon.pid');
const CLAUDE_SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

// ─── Utilities ───────────────────────────────────────────────────────────────

function runOsascript(script) {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', script], { timeout: 15000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout.trim());
    });
  });
}

function runOsascriptFile(filepath) {
  return new Promise((resolve, reject) => {
    execFile('osascript', [filepath], { timeout: 30000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout.trim());
    });
  });
}

function runCommand(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000 }, (err, stdout) => {
      resolve(err ? '' : stdout.trim());
    });
  });
}

function processIsRunning(pid) {
  try {
    process.kill(parseInt(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function readJSON(filepath) {
  try {
    return JSON.parse(fs.readFileSync(filepath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJSON(filepath, data) {
  fs.writeFileSync(filepath, JSON.stringify(data, null, 2));
}

function now() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function projectDirToPath(dirName) {
  // Convert "-Users-sharonkatz-repos-fleet" to "~/repos/fleet"
  return dirName.replace(/^-Users-[^-]+-/, '~/').replace(/-/g, '/');
}

function getProjectDirs() {
  try {
    return fs.readdirSync(CLAUDE_PROJECTS_DIR)
      .filter(d => {
        const full = path.join(CLAUDE_PROJECTS_DIR, d);
        return fs.statSync(full).isDirectory() && fs.readdirSync(full).some(f => f.endsWith('.jsonl'));
      })
      .map(d => ({ dir: d, label: projectDirToPath(d), count: fs.readdirSync(path.join(CLAUDE_PROJECTS_DIR, d)).filter(f => f.endsWith('.jsonl')).length }))
      .sort((a, b) => b.count - a.count);
  } catch { return []; }
}

function generateBadge(topic) {
  if (!topic) return '';
  const t = topic.toLowerCase();

  // 1. Ticket/issue numbers (highest priority)
  const ticketMatch = t.match(/(?:solve|fix|review|reproduce|spec|issue|#|\/issues\/|\/pull\/)\s*(\d{4,5})/i);
  if (ticketMatch) return ticketMatch[1];

  // 2. PR numbers
  const prMatch = t.match(/(?:pr|pull)[/ #]*(\d{4,5})/i);
  if (prMatch) return 'pr-' + prMatch[1];

  // 3. Confidential issues
  const confMatch = t.match(/confidential.*?(\d{4,5})/);
  if (confMatch) return 'conf-' + confMatch[1];

  // 4. Action + subject patterns
  const actionPatterns = [
    [/review\s+(\w+)/i, (m) => 'review-' + m[1].substring(0, 8)],
    [/fix\s+(\w+)/i, (m) => 'fix-' + m[1].substring(0, 8)],
    [/reproduce\s+(\w+)/i, (m) => 'repro-' + m[1].substring(0, 8)],
    [/spec\s+(\w+)/i, (m) => 'spec-' + m[1].substring(0, 8)],
    [/create\s+(\w+)/i, (m) => 'create-' + m[1].substring(0, 8)],
    [/add\s+(\w+)/i, (m) => 'add-' + m[1].substring(0, 8)],
    [/update\s+(\w+)/i, (m) => 'update-' + m[1].substring(0, 8)],
  ];
  for (const [pattern, fn] of actionPatterns) {
    const m = t.match(pattern);
    if (m) return fn(m);
  }

  // 5. Known topic keywords
  const keywords = {
    'ci': 'ci-fix', 'failing': 'ci-fix', 'lint': 'lint',
    'dark mode': 'dark-mode', 'dark-mode': 'dark-mode',
    'release': 'release', 'cutting': 'release',
    'demo': 'demo', 'interview': 'interview',
    'datadog': 'datadog', 'grafana': 'grafana',
    'slack': 'slack', 'handbook': 'handbook',
    'security': 'security', 'vuln': 'vuln',
    'disk': 'disk-cleanup', 'cleanup': 'cleanup',
    'config': 'config', 'migration': 'migration',
  };
  for (const [key, badge] of Object.entries(keywords)) {
    if (t.includes(key)) return badge;
  }

  // 6. First two meaningful words
  const stopwords = new Set(['this','that','what','with','from','have','just','want','need','please','here','the','and','for','can','you','are','about','how','all','there','been','will','would','could','should','also','into','some','them','were','does','look','tell','make','like','know']);
  const words = t.replace(/[^a-z0-9\s]/g, '').split(/\s+/)
    .filter(w => w.length > 2 && !stopwords.has(w));
  if (words.length >= 2) return words[0].substring(0, 8) + '-' + words[1].substring(0, 6);
  if (words.length === 1) return words[0].substring(0, 12);

  return '';
}

function findProjectDir(claudeSessionId) {
  try {
    for (const d of fs.readdirSync(CLAUDE_PROJECTS_DIR)) {
      const jsonl = path.join(CLAUDE_PROJECTS_DIR, d, `${claudeSessionId}.jsonl`);
      if (fs.existsSync(jsonl)) return d;
    }
  } catch {}
  return null;
}

function getSessionFileSize(claudeSessionId) {
  if (!claudeSessionId) return 0;
  const projDir = findProjectDir(claudeSessionId);
  if (!projDir) return 0;
  let total = 0;
  const base = path.join(CLAUDE_PROJECTS_DIR, projDir);
  // JSONL file
  try { total += fs.statSync(path.join(base, `${claudeSessionId}.jsonl`)).size; } catch {}
  // Session directory (if exists)
  try {
    const dir = path.join(base, claudeSessionId);
    if (fs.statSync(dir).isDirectory()) {
      const files = fs.readdirSync(dir);
      for (const f of files) {
        try { total += fs.statSync(path.join(dir, f)).size; } catch {}
      }
    }
  } catch {}
  return total;
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function deleteSessionFile(claudeSessionId) {
  if (!claudeSessionId) return false;
  const projDir = findProjectDir(claudeSessionId);
  if (!projDir) return false;
  const base = path.join(CLAUDE_PROJECTS_DIR, projDir);
  let deleted = false;
  // Delete the JSONL conversation file
  try { fs.unlinkSync(path.join(base, `${claudeSessionId}.jsonl`)); deleted = true; } catch {}
  // Delete the session directory (contains worktree data, etc.)
  try {
    const dir = path.join(base, claudeSessionId);
    if (fs.statSync(dir).isDirectory()) {
      fs.rmSync(dir, { recursive: true });
      deleted = true;
    }
  } catch {}
  return deleted;
}

// ─── State Management ────────────────────────────────────────────────────────
// All persistent data lives in a single state.json file:
//   { snapshot: { timestamp, sessions[] }, history: [], notes: {} }

function loadState() {
  const state = readJSON(STATE_FILE);
  if (state && state.snapshot) return state;

  // Migrate from old separate files if they exist
  const migrated = {
    snapshot: readJSON(path.join(SNAPSHOT_DIR, 'latest.json')) || { timestamp: '', session_count: 0, sessions: [] },
    history: readJSON(path.join(SNAPSHOT_DIR, 'history.json')) || [],
    notes: readJSON(path.join(SNAPSHOT_DIR, 'notes.json')) || {}
  };
  saveState(migrated);
  return migrated;
}

function saveState(state) {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  writeJSON(STATE_FILE, state);
}

// ─── Snapshot Logic ──────────────────────────────────────────────────────────

const ITERM_APPLESCRIPT = `
tell application "iTerm2"
    set output to ""
    repeat with w from 1 to (count of windows)
        set win to window w
        repeat with t from 1 to (count of tabs of win)
            set theTab to tab t of win
            repeat with s from 1 to (count of sessions of theTab)
                set sess to session s of theTab
                set b to ""
                try
                    tell sess
                        set b to (variable named "badge")
                    end tell
                end try
                set output to output & (id of win) & "\t" & t & "\t" & s & "\t" & (unique ID of sess) & "\t" & (tty of sess) & "\t" & b & "\t" & (name of sess) & linefeed
            end repeat
        end repeat
    end repeat
    return output
end tell`;

let snapshotInProgress = false;

// ─── Alerts ──────────────────────────────────────────────────────────────────
let alertTimerId = null;
let alertCadenceMin = 60;
let alertRunning = false;
let alertLog = [];

function startAlertTimer() {
  stopAlertTimer();
  alertTimerId = setInterval(() => runAlertTask(), alertCadenceMin * 60000);
  console.log(`[alerts] Started with ${alertCadenceMin} min cadence`);
  runAlertTask();
}

function stopAlertTimer() {
  if (alertTimerId) {
    clearInterval(alertTimerId);
    alertTimerId = null;
    console.log('[alerts] Stopped');
  }
}

const ALERT_BOARDS = [
  { number: 71, name: '#g-orchestration' },
  { number: 97, name: 'Supply Chain' },
  { number: 106, name: 'Power to PC' },
];
const ALERT_NO_MS_STATUSES = ['in progress', 'ready for review', 'awaiting qa', 'ready for release'];
const ALERT_UNRELEASED_BUG_STATUSES = ['inbox', 'drafting', 'ready', 'blocked', 'in progress', 'ready for review', 'awaiting qa'];

function ghGraphQL(query, variables) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(variables || {})) {
    args.push('-f', `${k}=${v}`);
  }
  return new Promise((resolve, reject) => {
    execFile('gh', args, { timeout: 30000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
  });
}

async function fetchBoardItems(projectNum) {
  const query = `query($cursor: String) {
  organization(login: "fleetdm") {
    projectV2(number: ${projectNum}) {
      items(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          status: fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
          content {
            ... on Issue { number title url milestone { title } assignees(first: 5) { nodes { login } } labels(first: 20) { nodes { name } } }
            ... on PullRequest { number title url milestone { title } assignees(first: 5) { nodes { login } } labels(first: 20) { nodes { name } } }
          }
        }
      }
    }
  }}`;

  const all = [];
  let cursor = null;
  for (let page = 0; page < 30; page++) {
    const vars = cursor ? { cursor } : {};
    const data = await ghGraphQL(query, vars);
    const items = data?.data?.organization?.projectV2?.items;
    if (!items) break;
    for (const item of items.nodes) {
      const content = item?.content;
      if (!content) continue;
      all.push({
        number: content.number,
        title: content.title,
        url: content.url,
        status: item?.status?.name || '',
        assignees: (content.assignees?.nodes || []).map(a => a.login),
        labels: (content.labels?.nodes || []).map(l => l.name),
        hasMilestone: !!content.milestone,
      });
    }
    if (!items.pageInfo.hasNextPage) break;
    cursor = items.pageInfo.endCursor;
  }
  return all;
}

function statusMatches(statusName, patterns) {
  const lower = statusName.toLowerCase();
  return patterns.some(p => lower.includes(p));
}

async function fetchLinkedPRs(issueUrl) {
  const m = issueUrl.match(/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
  if (!m) return [];
  const [, owner, repo, num] = m;
  const query = `{
  repository(owner: "${owner}", name: "${repo}") {
    issue(number: ${num}) {
      timelineItems(first: 30, itemTypes: [CONNECTED_EVENT, CROSS_REFERENCED_EVENT]) {
        nodes {
          ... on ConnectedEvent { subject { ... on PullRequest { number url state assignees(first: 5) { nodes { login } } } } }
          ... on CrossReferencedEvent { source { ... on PullRequest { number url state assignees(first: 5) { nodes { login } } } } }
        }
      }
    }
  }}`;
  try {
    const data = await ghGraphQL(query);
    const nodes = data?.data?.repository?.issue?.timelineItems?.nodes || [];
    const seen = new Set();
    const prs = [];
    for (const n of nodes) {
      const pr = n.subject || n.source;
      if (!pr || !pr.number || seen.has(pr.number)) continue;
      seen.add(pr.number);
      prs.push({ number: pr.number, url: pr.url, state: pr.state, assignees: (pr.assignees?.nodes || []).map(a => a.login) });
    }
    return prs;
  } catch { return []; }
}

async function runAlertTask() {
  if (alertRunning) return;
  alertRunning = true;
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[alerts] Running task at ${ts}`);

  try {
    const noMsResults = [];
    const unreleasedBugResults = [];

    for (const board of ALERT_BOARDS) {
      console.log(`[alerts] Fetching ${board.name}...`);
      const items = await fetchBoardItems(board.number);

      const noMs = items.filter(i => statusMatches(i.status, ALERT_NO_MS_STATUSES) && !i.hasMilestone);
      if (noMs.length > 0) noMsResults.push({ board: board.name, items: noMs });

      const bugs = items.filter(i => statusMatches(i.status, ALERT_UNRELEASED_BUG_STATUSES) && i.labels.includes('~unreleased bug'));
      if (bugs.length > 0) unreleasedBugResults.push({ board: board.name, items: bugs });
    }

    // Log: no milestone check
    const noMsTotal = noMsResults.reduce((s, r) => s + r.items.length, 0);
    if (noMsTotal === 0) {
      alertLog.push({ time: ts, check: 'no-milestone', message: 'No milestone: all clear.', count: 0 });
    } else {
      alertLog.push({ time: ts, check: 'no-milestone', message: `No milestone: ${noMsTotal} ticket${noMsTotal > 1 ? 's' : ''}`, count: noMsTotal, details: noMsResults });
    }
    console.log(`[alerts] No milestone: ${noMsTotal} found`);

    // Enrich unreleased bugs with linked PR assignees
    for (const r of unreleasedBugResults) {
      for (const item of r.items) {
        const prs = await fetchLinkedPRs(item.url);
        const allNames = new Set();
        let hasUnassigned = false;
        for (const pr of prs) {
          if (pr.assignees.length === 0) hasUnassigned = true;
          for (const a of pr.assignees) allNames.add(a);
        }
        const names = [...allNames];
        if (prs.length === 0) {
          item.reviewers = 'no PRs';
        } else if (names.length === 0) {
          item.reviewers = 'no assignee';
        } else if (hasUnassigned) {
          item.reviewers = names.join(', ') + ' (some PRs unassigned)';
        } else {
          item.reviewers = names.join(', ');
        }
      }
    }

    // Log: unreleased bug check
    const bugTotal = unreleasedBugResults.reduce((s, r) => s + r.items.length, 0);
    if (bugTotal === 0) {
      alertLog.push({ time: ts, check: 'unreleased-bug', message: 'Unreleased bugs: all clear.', count: 0 });
    } else {
      alertLog.push({ time: ts, check: 'unreleased-bug', message: `Unreleased bugs: ${bugTotal} ticket${bugTotal > 1 ? 's' : ''}`, count: bugTotal, details: unreleasedBugResults });
    }
    console.log(`[alerts] Unreleased bugs: ${bugTotal} found`);

    while (alertLog.length > 100) alertLog.shift();
  } catch (err) {
    alertLog.push({ time: ts, message: `Error: ${err.message}`, count: -1 });
    console.error(`[alerts] Error:`, err.message);
  }

  alertRunning = false;
}

async function takeSnapshot() {
  if (snapshotInProgress) return null;
  snapshotInProgress = true;

  try {
    const raw = await runOsascript(ITERM_APPLESCRIPT).catch(() => '');
    if (!raw) {
      console.log(`[${now()}] Warning: could not reach iTerm2`);
      snapshotInProgress = false;
      return null;
    }

    const lines = raw.split('\n').filter(l => l.trim());
    const sessions = [];

    for (const line of lines) {
      const parts = line.split('\t');
      if (parts.length < 7) continue;

      const [winId, tab, sess, itermUuid, tty, badge, ...nameParts] = parts;
      const sessName = nameParts.join('\t');
      const shortTty = path.basename(tty);

      // Find Claude process on this TTY
      let claudeSessionId = '';
      let cwd = '';
      const psOut = await runCommand('ps', ['-t', shortTty, '-o', 'pid,command']);
      const claudeMatch = psOut.split('\n').find(l => l.includes('claude') && !l.includes('awk'));
      if (claudeMatch) {
        const claudePid = claudeMatch.trim().split(/\s+/)[0];
        const sessFile = path.join(CLAUDE_SESSIONS_DIR, `${claudePid}.json`);
        const sessData = readJSON(sessFile);
        if (sessData) {
          claudeSessionId = sessData.sessionId || '';
          cwd = sessData.cwd || '';
        }
      }

      // If Claude is no longer running but this TTY had a session before, preserve it
      if (!claudeSessionId) {
        const prevState = loadState();
        if (prevState.snapshot && prevState.snapshot.sessions) {
          const prev = prevState.snapshot.sessions.find(s => s.iterm_uuid === itermUuid);
          if (prev && prev.claude_session_id) {
            claudeSessionId = prev.claude_session_id;
            cwd = cwd || prev.cwd || '';
          }
        }
      }

      // Get cwd from the shell process if not already set (non-Claude terminals)
      if (!cwd) {
        const shellMatch = psOut.split('\n').find(l => l.includes('-zsh') || l.includes('bash'));
        if (shellMatch) {
          const shellPid = shellMatch.trim().split(/\s+/)[0];
          cwd = await runCommand('lsof', ['-a', '-p', shellPid, '-d', 'cwd', '-Fn']).then(out => {
            const line = out.split('\n').find(l => l.startsWith('n'));
            return line ? line.slice(1) : '';
          });
        }
      }

      // Find foreground process
      const statOut = await runCommand('ps', ['-t', shortTty, '-o', 'stat,command']);
      let procName = 'unknown';
      const fgLine = statOut.split('\n').find(l => l.match(/^\s*\S*\+/));
      if (fgLine) {
        const cmd = fgLine.trim().split(/\s+/).slice(1)[0] || '';
        procName = path.basename(cmd);
      }

      // Get last activity time from JSONL file modification time
      let lastActive = '';
      if (claudeSessionId) {
        const projDir = findProjectDir(claudeSessionId);
        const jsonlFile = projDir ? path.join(CLAUDE_PROJECTS_DIR, projDir, `${claudeSessionId}.jsonl`) : '';
        try {
          const stat = fs.statSync(jsonlFile);
          lastActive = stat.mtime.toISOString().replace('T', ' ').slice(0, 16);
        } catch {}
      }

      sessions.push({
        window_id: parseInt(winId) || 0,
        tab: parseInt(tab) || 1,
        session: parseInt(sess) || 1,
        iterm_uuid: itermUuid,
        tty,
        badge: badge || '',
        session_name: sessName || '',
        process: procName,
        claude_session_id: claudeSessionId,
        cwd,
        last_active: lastActive
      });
    }

    // For non-Claude shell sessions, save recent commands from ~/.zsh_history
    // so we have them if the terminal is killed accidentally. This is shared
    // history (not per-terminal) but it's completely silent.
    const state = loadState();
    const hasNonClaude = sessions.some(s => !s.claude_session_id && (s.process === '-zsh' || s.process === 'bash' || s.process === 'zsh'));
    if (hasNonClaude) {
      try {
        const histFile = path.join(os.homedir(), '.zsh_history');
        const histRaw = fs.readFileSync(histFile, 'utf8');
        const lines = histRaw.split('\n').filter(l => l.trim());
        const cmds = lines.slice(-30).map(l => {
          // zsh history format: ": timestamp:0;command" or just "command"
          const match = l.match(/^:\s*\d+:\d+;(.+)/);
          return match ? match[1] : l;
        }).filter(l => l && !l.startsWith('fc ')
          && !l.includes('tt-restore') && !l.includes('tt-hist')
          && !l.includes('SetBadgeFormat') && !l.includes('source /var/folders')
          && !l.includes('claude --dangerously') && !l.includes('claude --resume')
          && !l.includes('&& clear') && !l.includes('--name '));
        for (const sess of sessions) {
          if (!sess.claude_session_id && (sess.process === '-zsh' || sess.process === 'bash' || sess.process === 'zsh')) {
            state.notes[`hist:${sess.iterm_uuid}`] = cmds;
          }
        }
      } catch {}
    }

    const snapshot = {
      timestamp: now(),
      session_count: sessions.length,
      sessions
    };

    // Update state, preserving missing sessions from previous snapshot
    const liveUuids = new Set(sessions.map(s => s.iterm_uuid));
    const liveSessionIds = new Set(sessions.filter(s => s.claude_session_id).map(s => s.claude_session_id));
    const parkedIds = new Set(state.history.map(h => h.claude_session_id || h.iterm_uuid));
    if (state.snapshot && state.snapshot.sessions) {
      for (const prev of state.snapshot.sessions) {
        if (liveUuids.has(prev.iterm_uuid)) continue;
        if (prev.claude_session_id && liveSessionIds.has(prev.claude_session_id)) continue;
        const key = prev.claude_session_id || prev.iterm_uuid;
        if (parkedIds.has(key)) continue;
        // Keep Claude sessions as missing
        if (prev.claude_session_id) {
          sessions.push(prev);
        }
        // Keep non-Claude sessions that have saved history (killed accidentally)
        else if (state.notes[`hist:${prev.iterm_uuid}`]) {
          prev.cmd_history = state.notes[`hist:${prev.iterm_uuid}`];
          prev.process = 'killed';
          sessions.push(prev);
        }
      }
      snapshot.sessions = sessions;
      snapshot.session_count = sessions.length;
    }
    state.snapshot = snapshot;
    saveState(state);

    // Timestamped backup
    const backupName = `snapshot-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)}.json`;
    writeJSON(path.join(SNAPSHOT_DIR, backupName), snapshot);

    // Prune old backups (keep last 50)
    const backups = fs.readdirSync(SNAPSHOT_DIR)
      .filter(f => f.startsWith('snapshot-') && f.endsWith('.json'))
      .sort()
      .reverse();
    for (const old of backups.slice(50)) {
      fs.unlinkSync(path.join(SNAPSHOT_DIR, old));
    }

    const claudeCount = sessions.filter(s => s.claude_session_id).length;
    console.log(`[${now()}] Snapshot: ${sessions.length} sessions (${claudeCount} Claude)`);

    return snapshot;
  } finally {
    snapshotInProgress = false;
  }
}

// ─── Liveness Check ──────────────────────────────────────────────────────────

function getRunningSessionIds() {
  const running = new Set();
  try {
    const files = fs.readdirSync(CLAUDE_SESSIONS_DIR).filter(f => f.endsWith('.json'));
    for (const f of files) {
      const pid = f.replace('.json', '');
      if (processIsRunning(pid)) {
        const data = readJSON(path.join(CLAUDE_SESSIONS_DIR, f));
        if (data && data.sessionId) {
          running.add(data.sessionId);
        }
      }
    }
  } catch { /* no sessions dir */ }
  return running;
}

// ─── Focus / Park / Restore ─────────────────────────────────────────────────

async function focusSession(itermUuid) {
  try {
    await runOsascript(`
tell application "iTerm2"
    activate
    repeat with w from 1 to (count of windows)
        set win to window w
        repeat with t from 1 to (count of tabs of win)
            repeat with s from 1 to (count of sessions of tab t of win)
                set sess to session s of tab t of win
                if (unique ID of sess) is "${itermUuid}" then
                    select win
                    return "focused"
                end if
            end repeat
        end repeat
    end repeat
    return "not found"
end tell`);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function parkSession(itermUuid) {
  const state = loadState();
  const session = state.snapshot.sessions.find(s => s.iterm_uuid === itermUuid);
  if (!session) return { ok: false, error: 'Session not found' };

  // Capture recent commands from ~/.zsh_history (shared, but silent)
  let cmdHistory = [];
  try {
    const histFile = path.join(os.homedir(), '.zsh_history');
    const histRaw = fs.readFileSync(histFile, 'utf8');
    const lines = histRaw.split('\n').filter(l => l.trim());
    cmdHistory = lines.slice(-30).map(l => {
      const match = l.match(/^:\s*\d+:\d+;(.+)/);
      return match ? match[1] : l;
    }).filter(l => l && !l.startsWith('fc '));
  } catch {}

  // Add or update in history
  const key = session.claude_session_id || session.iterm_uuid;
  const existingIdx = state.history.findIndex(h => (h.claude_session_id || h.iterm_uuid) === key);
  const entry = {
    ...session,
    parked_at: new Date().toISOString().replace('T', ' ').slice(0, 16),
    cmd_history: cmdHistory.length ? cmdHistory : undefined
  };
  if (existingIdx >= 0) {
    state.history[existingIdx] = entry;
  } else {
    state.history.push(entry);
  }
  saveState(state);

  // Close the iTerm2 session
  try {
    await runOsascript(`
tell application "iTerm2"
    repeat with w from 1 to (count of windows)
        set win to window w
        repeat with t from 1 to (count of tabs of win)
            repeat with s from 1 to (count of sessions of tab t of win)
                set sess to session s of tab t of win
                if (unique ID of sess) is "${itermUuid}" then
                    close sess
                    return "closed"
                end if
            end repeat
        end repeat
    end repeat
    return "not found"
end tell`);
  } catch { /* window may already be closed */ }

  // Wait for iTerm2 to finish processing the close, then snapshot
  await new Promise(r => setTimeout(r, 2000));
  await takeSnapshot();
  return { ok: true, badge: session.badge };
}

async function createNewSession(badge) {
  const cwd = path.join(os.homedir(), 'repos', 'fleet');
  const badgeB64 = badge ? Buffer.from(badge).toString('base64') : '';
  const nameFlag = badge ? ` --name '${badge.replace(/'/g, '')}'` : '';
  const claudeCmd = `claude --dangerously-skip-permissions${nameFlag}`;

  const tmpFile = path.join(os.tmpdir(), `tt-new-${Date.now()}.applescript`);
  const badgeLine = badgeB64
    ? `write text "printf '\\\\e]1337;SetBadgeFormat=%s\\\\a' '${badgeB64}'"\n        delay 2`
    : '';
  fs.writeFileSync(tmpFile, `tell application "iTerm2"
    set newWindow to (create window with default profile)
    tell current session of current tab of newWindow
        write text "cd ${cwd}"
        delay 1
        ${badgeLine}
        write text "${claudeCmd}"
    end tell
end tell`);

  try {
    await runOsascriptFile(tmpFile);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }

  // Wait for the window and badge to be set, then snapshot
  await new Promise(r => setTimeout(r, 4000));
  await takeSnapshot();
  return { ok: true };
}

async function restoreSession(sessionId, fromHistory) {
  const state = loadState();
  let session;
  let historyIdx = -1;

  if (fromHistory) {
    const idx = state.history.findIndex(h =>
      h.claude_session_id === sessionId || h.iterm_uuid === sessionId);
    if (idx === -1) return { ok: false, error: 'Not found in history' };
    session = { ...state.history[idx] };
    historyIdx = idx;
  } else {
    session = state.snapshot.sessions.find(s => s.claude_session_id === sessionId);
    if (!session) return { ok: false, error: 'Session not found' };
  }

  const cwd = (session.cwd || os.homedir()).replace(/'/g, "'\\''");
  const badgeB64 = Buffer.from(session.badge || '').toString('base64');

  // Filter ttracker noise from command history
  const noisePatterns = ['source /var/folders', 'tt-restore', 'tt-hist', 'SetBadgeFormat', 'printf.*1337', 'rm -f /var/folders', 'claude --dangerously', 'claude --resume', 'cd /Users/', "cd '/Users/", '&& clear', '--name '];
  const cleanHistory = (session.cmd_history || []).filter(cmd => {
    return !noisePatterns.some(p => cmd.includes(p) || cmd.match(new RegExp(p)));
  });

  // Build the command to run after cd + badge
  let launchCmd;
  if (session.claude_session_id) {
    launchCmd = SAFE_MODE
      ? `claude --resume ${session.claude_session_id}`
      : `claude --dangerously-skip-permissions --resume ${session.claude_session_id}`;
  } else {
    launchCmd = '';
  }

  // For non-Claude sessions with history, write a display script
  let histFile = '';
  if (!launchCmd && cleanHistory.length) {
    histFile = path.join(os.tmpdir(), `tt-hist-display-${Date.now()}.txt`);
    fs.writeFileSync(histFile, cleanHistory.join('\n'));
  }

  // Open a new window, wait for shell to be ready, then set badge via TTY
  // and run commands via write text
  const tmpFile = path.join(os.tmpdir(), `tt-restore-${Date.now()}.applescript`);
  let commands = [`write text "cd '${cwd}' && clear"`];
  if (launchCmd) {
    commands.push(`delay 1`);
    commands.push(`write text "${launchCmd}"`);
  } else if (histFile) {
    commands.push(`delay 0.5`);
    const showScript = path.join(os.tmpdir(), `tt-show-${Date.now()}.sh`);
    fs.writeFileSync(showScript, [
      '#!/bin/bash',
      `printf '\\033[1;36m--- Last commands before parking ---\\033[0m\\n'`,
      `cat ${histFile}`,
      `printf '\\033[1;36m------\\033[0m\\n'`,
      `rm -f ${histFile} ${showScript}`
    ].join('\\n') + '\\n');
    fs.chmodSync(showScript, '755');
    commands.push(`write text "source ${showScript}"`);
  }

  fs.writeFileSync(tmpFile, `tell application "iTerm2"
    set newWindow to (create window with default profile)
    tell current session of current tab of newWindow
        ${commands.join('\n        ')}
    end tell
    return tty of current session of current tab of newWindow
end tell`);

  let newTty = '';
  try {
    newTty = await runOsascriptFile(tmpFile);
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }

  // Set badge via direct TTY write (silent, no visible command)
  if (badgeB64 && newTty) {
    await new Promise(r => setTimeout(r, 1000));
    try { fs.writeFileSync(newTty, `\x1b]1337;SetBadgeFormat=${badgeB64}\x07`); } catch {}
  }

  // Rename the Claude session after it starts
  if (session.badge && session.claude_session_id && newTty) {
    // Wait for Claude to fully initialize, then send /rename
    setTimeout(async () => {
      try {
        // Find the new window by TTY
        await runOsascript(`
tell application "iTerm2"
    repeat with w from 1 to (count of windows)
        repeat with t from 1 to (count of tabs of (window w))
            repeat with s from 1 to (count of sessions of tab t of (window w))
                set sess to session s of tab t of (window w)
                if (tty of sess) is "${newTty}" then
                    tell sess
                        write text "/rename ${session.badge.replace(/"/g, '')}"
                    end tell
                    return "done"
                end if
            end repeat
        end repeat
    end repeat
end tell`);
      } catch {}
    }, 8000);
  }

  // Remove from history only after successful restore
  if (fromHistory && historyIdx >= 0) {
    const freshState = loadState();
    freshState.history.splice(historyIdx, 1);
    saveState(freshState);
  }

  // Take fresh snapshot after a delay (let the window open)
  await new Promise(r => setTimeout(r, 4000));
  await takeSnapshot();
  return { ok: true, badge: session.badge };
}

// ─── API Handler ─────────────────────────────────────────────────────────────

async function handleAPI(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathParts = url.pathname.split('/').filter(Boolean);

  // GET /api/sessions
  if (req.method === 'GET' && url.pathname === '/api/sessions') {
    const state = loadState();
    const running = getRunningSessionIds();
    // Exclude from parked list any session that is currently running in a live terminal
    const parkedIds = new Set(state.history.filter(h => h.claude_session_id && !running.has(h.claude_session_id)).map(h => h.claude_session_id));

    // Quick check: get current session names from iTerm2 for live claude status
    const liveNames = {};
    try {
      const nameData = await runOsascript(ITERM_APPLESCRIPT).catch(() => '');
      if (nameData) {
        for (const line of nameData.split('\n').filter(l => l.trim())) {
          const parts = line.split('\t');
          if (parts.length >= 7) {
            liveNames[parts[3]] = parts.slice(6).join('\t'); // iterm_uuid -> session_name
          }
        }
      }
    } catch {}
    // Update session names with live data
    for (const s of state.snapshot.sessions) {
      if (liveNames[s.iterm_uuid]) s.session_name = liveNames[s.iterm_uuid];
    }

    const sessions = state.snapshot.sessions
      .filter(s => {
        const key = s.claude_session_id || s.iterm_uuid;
        return !parkedIds.has(key);
      })
      .map(s => {
        const name = s.session_name || '';
        const firstChar = name.charAt(0);
        // Claude status: ✳ = waiting for input, spinner dots = working
        return {
          ...s,
          note: state.notes[s.claude_session_id] || state.notes[s.iterm_uuid] || '',
          file_size: getSessionFileSize(s.claude_session_id),
          status: s.process === 'killed' ? 'killed'
            : !s.claude_session_id
              ? (s.process === '-zsh' || s.process === 'bash' || s.process === 'zsh' ? 'no-claude' : 'no-claude-running')
            : !running.has(s.claude_session_id) ? 'missing'
            : (firstChar === '\u2733' || firstChar === '*') ? 'waiting'
            : 'working'
        };
      });

    // Sort by last_active descending (most recent first)
    sessions.sort((a, b) => (b.last_active || '').localeCompare(a.last_active || ''));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...state.snapshot, sessions }));
    return;
  }

  // GET /api/history
  if (req.method === 'GET' && url.pathname === '/api/history') {
    const state = loadState();
    const running = getRunningSessionIds();

    const entries = state.history
      .filter(h => !h.claude_session_id || !running.has(h.claude_session_id))
      .map(h => ({
        ...h,
        note: (h.claude_session_id && state.notes[h.claude_session_id]) || '',
        file_size: getSessionFileSize(h.claude_session_id),
        status: 'parked'
      }));

    // Sort by parked_at descending (most recent first)
    entries.sort((a, b) => (b.parked_at || '').localeCompare(a.parked_at || ''));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(entries));
    return;
  }

  // GET /api/search?q=...&deep=1
  if (req.method === 'GET' && url.pathname === '/api/search') {
    const query = (url.searchParams.get('q') || '').toLowerCase();
    const deep = url.searchParams.get('deep') === '1';
    if (!query) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing q parameter' }));
      return;
    }

    const state = loadState();
    const results = [];
    const projectDir = CLAUDE_PROJECTS_DIR;

    // Build list of all sessions to search
    const allSessions = [];
    const running = getRunningSessionIds();
    for (const s of state.snapshot.sessions) {
      if (s.claude_session_id) {
        allSessions.push({ ...s, location: 'Active Sessions', status: running.has(s.claude_session_id) ? 'running' : 'missing' });
      }
    }
    for (let i = 0; i < state.history.length; i++) {
      const h = state.history[i];
      if (h.claude_session_id) {
        allSessions.push({ ...h, location: 'Parked Sessions' });
      }
    }

    // Phase 1: Surface search (badge, session_name, notes)
    for (const s of allSessions) {
      const badge = (s.badge || '').toLowerCase();
      const name = (s.session_name || '').toLowerCase();
      const note = (state.notes[s.claude_session_id] || '').toLowerCase();
      if (badge.includes(query) || name.includes(query) || note.includes(query)) {
        const matchField = badge.includes(query) ? 'badge' : name.includes(query) ? 'session name' : 'note';
        results.push({ ...s, match: `Found in ${matchField}`, phase: 'surface' });
      }
    }

    if (!deep) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results, phase: 'surface', done: false }));
      return;
    }

    // Phase 2: Deep search (first 5 user messages in JSONL)
    for (const s of allSessions) {
      // Skip if already found in surface
      if (results.some(r => r.claude_session_id === s.claude_session_id)) continue;

      const projDir = findProjectDir(s.claude_session_id);
      const jsonlFile = projDir ? path.join(CLAUDE_PROJECTS_DIR, projDir, `${s.claude_session_id}.jsonl`) : '';
      try {
        if (!fs.existsSync(jsonlFile)) continue;
        const lines = fs.readFileSync(jsonlFile, 'utf8').split('\n');
        let msgCount = 0;
        let found = false;
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line);
            if (obj.type === 'user') {
              const content = obj.message?.content || '';
              let text = '';
              if (typeof content === 'string') text = content;
              else if (Array.isArray(content)) {
                text = content.filter(c => c.type === 'text').map(c => c.text).join(' ');
              }
              if (text.toLowerCase().includes(query)) {
                const snippet = text.substring(Math.max(0, text.toLowerCase().indexOf(query) - 30), text.toLowerCase().indexOf(query) + query.length + 30).replace(/\n/g, ' ');
                results.push({ ...s, match: `"...${snippet}..."`, phase: 'deep' });
                found = true;
                break;
              }
              msgCount++;
              if (msgCount >= 20) break;
            }
          } catch {}
        }
      } catch {}
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results, phase: 'deep', done: true, searched: allSessions.length }));
    return;
  }

  // GET /api/projects
  if (req.method === 'GET' && url.pathname === '/api/projects') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getProjectDirs()));
    return;
  }

  // POST /api/import-sessions
  if (req.method === 'POST' && url.pathname === '/api/import-sessions') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { projectDir } = JSON.parse(body);
    const fullDir = path.join(CLAUDE_PROJECTS_DIR, projectDir);
    if (!fs.existsSync(fullDir)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Project not found' }));
      return;
    }

    const state = loadState();
    const runningIds = getRunningSessionIds();
    const existingIds = new Set([
      ...state.snapshot.sessions.filter(s => s.claude_session_id).map(s => s.claude_session_id),
      ...state.history.filter(h => h.claude_session_id).map(h => h.claude_session_id),
      ...runningIds
    ]);

    const files = fs.readdirSync(fullDir).filter(f => f.endsWith('.jsonl'));
    let imported = 0;
    const friendlyPath = projectDirToPath(projectDir);

    for (const f of files) {
      const sid = f.replace('.jsonl', '');
      if (existingIds.has(sid)) continue;

      const jsonlPath = path.join(fullDir, f);
      const mtime = fs.statSync(jsonlPath).mtime;
      const parkedAt = mtime.toISOString().replace('T', ' ').slice(0, 16);

      // Extract first user message as topic
      let topic = '';
      try {
        const content = fs.readFileSync(jsonlPath, 'utf8');
        for (const line of content.split('\n')) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line);
            if (obj.type === 'user') {
              const msg = obj.message?.content || '';
              let text = '';
              if (typeof msg === 'string') text = msg;
              else if (Array.isArray(msg)) {
                text = msg.filter(c => c.type === 'text').map(c => c.text).join(' ');
              }
              text = text.replace(/<[^>]+>/g, '').trim();
              if (text.length > 5) {
                topic = text.substring(0, 80).replace(/\n/g, ' ');
                break;
              }
            }
          } catch {}
        }
      } catch {}

      // Generate badge from topic
      let badge = generateBadge(topic);
      // Disambiguate if badge already exists
      const existingBadges = state.history.map(h => h.badge);
      if (badge && existingBadges.includes(badge)) {
        // Try adding a word from the topic
        const extra = topic.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/)
          .filter(w => w.length > 2 && w !== badge && !['this','that','what','with','from','have','just','want','need','please','here','the','and','for'].includes(w));
        if (extra.length > 1) {
          badge = badge + '-' + extra[1].substring(0, 8);
        } else {
          // Append date fragment
          badge = badge + '-' + parkedAt.slice(5, 10).replace(' ', '');
        }
      }

      state.history.push({
        claude_session_id: sid,
        badge,
        session_name: topic || '(no topic)',
        cwd: friendlyPath.replace('~', os.homedir()),
        parked_at: parkedAt,
        window_id: 0, tab: 1, session: 1,
        iterm_uuid: '', tty: '', process: 'claude'
      });
      imported++;
    }

    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, imported, total: files.length, skipped: files.length - imported }));
    return;
  }

  // POST /api/new-session
  if (req.method === 'POST' && url.pathname === '/api/new-session') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { badge } = JSON.parse(body);
    const result = await createNewSession(badge || '');
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // POST /api/snapshot
  if (req.method === 'POST' && url.pathname === '/api/snapshot') {
    await takeSnapshot();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // POST /api/minimize-all
  if (req.method === 'POST' && url.pathname === '/api/minimize-all') {
    try {
      await runOsascript(`
tell application "iTerm2"
    set allWindows to every window
    repeat with win in allWindows
        set miniaturized of win to true
    end repeat
end tell`);
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // POST /api/focus/:iterm_uuid
  if (req.method === 'POST' && pathParts[0] === 'api' && pathParts[1] === 'focus' && pathParts[2]) {
    const result = await focusSession(decodeURIComponent(pathParts[2]));
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // POST /api/park/:iterm_uuid
  if (req.method === 'POST' && pathParts[0] === 'api' && pathParts[1] === 'park' && pathParts[2]) {
    const result = await parkSession(decodeURIComponent(pathParts[2]));
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // POST /api/park-missing/:claude_session_id (park a session that's already closed)
  if (req.method === 'POST' && pathParts[0] === 'api' && pathParts[1] === 'park-missing' && pathParts[2]) {
    const sid = decodeURIComponent(pathParts[2]);
    const state = loadState();
    const session = state.snapshot.sessions.find(s => s.claude_session_id === sid || s.iterm_uuid === sid);
    if (!session) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Session not found' }));
      return;
    }
    const key = session.claude_session_id || session.iterm_uuid;
    if (!state.history.some(h => (h.claude_session_id || h.iterm_uuid) === key)) {
      state.history.push({
        ...session,
        parked_at: new Date().toISOString().replace('T', ' ').slice(0, 16)
      });
    }
    // Remove from active snapshot
    state.snapshot.sessions = state.snapshot.sessions.filter(s =>
      s.claude_session_id !== sid && s.iterm_uuid !== sid);
    state.snapshot.session_count = state.snapshot.sessions.length;
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // POST /api/restore/:claude_session_id
  if (req.method === 'POST' && pathParts[0] === 'api' && pathParts[1] === 'restore' && pathParts[2]) {
    const result = await restoreSession(decodeURIComponent(pathParts[2]), false);
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // POST /api/restore-history/:claude_session_id
  if (req.method === 'POST' && pathParts[0] === 'api' && pathParts[1] === 'restore-history' && pathParts[2]) {
    const result = await restoreSession(decodeURIComponent(pathParts[2]), true);
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // POST /api/restore-killed/:iterm_uuid (restore a killed non-Claude session)
  if (req.method === 'POST' && pathParts[0] === 'api' && pathParts[1] === 'restore-killed' && pathParts[2]) {
    const uuid = decodeURIComponent(pathParts[2]);
    const state = loadState();
    const session = state.snapshot.sessions.find(s => s.iterm_uuid === uuid);
    if (!session) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Session not found' }));
      return;
    }

    // Open new terminal with badge, cd, and history display
    const cwd = (session.cwd || os.homedir()).replace(/'/g, "'\\''");
    const badgeB64 = Buffer.from(session.badge || '').toString('base64');
    const noisePatterns = ['source /var/folders', 'tt-restore', 'tt-hist', 'SetBadgeFormat', 'printf.*1337', 'rm -f /var/folders', 'claude --dangerously', 'claude --resume', 'cd /Users/', "cd '/Users/", '&& clear', '--name '];
    const cleanHistory = (session.cmd_history || []).filter(cmd =>
      !noisePatterns.some(p => cmd.includes(p) || cmd.match(new RegExp(p))));

    let histFile = '';
    if (cleanHistory.length) {
      histFile = path.join(os.tmpdir(), `tt-hist-display-${Date.now()}.txt`);
      fs.writeFileSync(histFile, cleanHistory.join('\n'));
    }

    const commands = [`write text "cd '${cwd}' && clear"`];
    if (histFile) {
      commands.push('delay 0.5');
      const showScript = path.join(os.tmpdir(), `tt-show-${Date.now()}.sh`);
    fs.writeFileSync(showScript, [
      '#!/bin/bash',
      `printf '\\033[1;36m--- Last commands before parking ---\\033[0m\\n'`,
      `cat ${histFile}`,
      `printf '\\033[1;36m------\\033[0m\\n'`,
      `rm -f ${histFile} ${showScript}`
    ].join('\\n') + '\\n');
    fs.chmodSync(showScript, '755');
    commands.push(`write text "source ${showScript}"`);
    }

    const tmpFile = path.join(os.tmpdir(), `tt-restore-${Date.now()}.applescript`);
    fs.writeFileSync(tmpFile, `tell application "iTerm2"
    set newWindow to (create window with default profile)
    tell current session of current tab of newWindow
        ${commands.join('\n        ')}
    end tell
    return tty of current session of current tab of newWindow
end tell`);

    let newTty = '';
    try {
      newTty = await runOsascriptFile(tmpFile);
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }

    if (badgeB64 && newTty) {
      await new Promise(r => setTimeout(r, 1000));
      try { fs.writeFileSync(newTty, `\x1b]1337;SetBadgeFormat=${badgeB64}\x07`); } catch {}
    }

    // Remove from snapshot and clean up
    state.snapshot.sessions = state.snapshot.sessions.filter(s => s.iterm_uuid !== uuid);
    state.snapshot.session_count = state.snapshot.sessions.length;
    delete state.notes[`hist:${uuid}`];
    saveState(state);

    await new Promise(r => setTimeout(r, 3000));
    await takeSnapshot();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // DELETE /api/delete-history/:claude_session_id
  if (req.method === 'DELETE' && pathParts[0] === 'api' && pathParts[1] === 'delete-history' && pathParts[2]) {
    const sid = decodeURIComponent(pathParts[2]);
    const state = loadState();
    const idx = state.history.findIndex(h => h.claude_session_id === sid || h.iterm_uuid === sid);
    if (idx === -1) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      return;
    }
    const entry = state.history[idx];
    const deleteFile = url.searchParams.get('deleteFile') === '1';

    // If requested, delete the Claude JSONL file for this specific session
    let fileDeleted = false;
    if (deleteFile && entry.claude_session_id) {
      fileDeleted = deleteSessionFile(entry.claude_session_id);
      console.log(`[delete] Claude file for ${entry.claude_session_id}: ${fileDeleted ? 'deleted' : 'not found'}`);
    }

    state.history.splice(idx, 1);
    // Also remove from snapshot if it was a carried-over missing session
    state.snapshot.sessions = state.snapshot.sessions.filter(s =>
      s.claude_session_id !== sid && s.iterm_uuid !== sid);
    state.snapshot.session_count = state.snapshot.sessions.length;
    // Clean up note
    delete state.notes[sid];
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, fileDeleted }));
    return;
  }

  // PUT /api/badge/:session_id
  if (req.method === 'PUT' && pathParts[0] === 'api' && pathParts[1] === 'badge' && pathParts[2]) {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { badge, iterm_uuid } = JSON.parse(body);
    const sid = decodeURIComponent(pathParts[2]);
    const state = loadState();

    // Update in snapshot
    for (const s of state.snapshot.sessions) {
      if (s.claude_session_id === sid || s.iterm_uuid === sid) {
        s.badge = badge;
      }
    }
    // Update in history
    for (const h of state.history) {
      if (h.claude_session_id === sid) {
        h.badge = badge;
      }
    }
    saveState(state);

    // Update iTerm2 badge by writing escape sequence directly to the TTY device
    const ttySession = state.snapshot.sessions.find(s =>
      s.claude_session_id === sid || s.iterm_uuid === sid);
    if (ttySession && ttySession.tty) {
      const badgeB64 = Buffer.from(badge).toString('base64');
      try {
        fs.writeFileSync(ttySession.tty, `\x1b]1337;SetBadgeFormat=${badgeB64}\x07`);
      } catch {}
    }

    // Rename the Claude session via /rename (only for running Claude sessions)
    if (badge && ttySession && ttySession.claude_session_id && ttySession.iterm_uuid) {
      try {
        await runOsascript(`
tell application "iTerm2"
    repeat with w from 1 to (count of windows)
        repeat with t from 1 to (count of tabs of (window w))
            repeat with s from 1 to (count of sessions of tab t of (window w))
                set sess to session s of tab t of (window w)
                if (unique ID of sess) is "${ttySession.iterm_uuid}" then
                    tell sess
                        write text "/rename ${badge.replace(/"/g, '')}"
                    end tell
                    return "done"
                end if
            end repeat
        end repeat
    end repeat
end tell`);
      } catch {}
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // POST /api/alerts/start
  if (req.method === 'POST' && url.pathname === '/api/alerts/start') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { cadence } = JSON.parse(body);
    alertCadenceMin = Math.max(1, Math.min(1440, cadence || 60));
    startAlertTimer();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, cadence: alertCadenceMin }));
    return;
  }

  // POST /api/alerts/stop
  if (req.method === 'POST' && url.pathname === '/api/alerts/stop') {
    stopAlertTimer();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // POST /api/alerts/run
  if (req.method === 'POST' && url.pathname === '/api/alerts/run') {
    if (alertRunning) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Task is currently running' }));
      return;
    }
    // Reset timer if active
    if (alertTimerId) {
      clearInterval(alertTimerId);
      alertTimerId = setInterval(() => runAlertTask(), alertCadenceMin * 60000);
    }
    await runAlertTask();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // POST /api/alerts/clear
  if (req.method === 'POST' && url.pathname === '/api/alerts/clear') {
    alertLog = [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/alerts/status
  if (req.method === 'GET' && url.pathname === '/api/alerts/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      active: !!alertTimerId,
      running: alertRunning,
      cadence: alertCadenceMin,
      log: alertLog.slice(-20)
    }));
    return;
  }

  // GET /api/confidential
  if (req.method === 'GET' && url.pathname === '/api/confidential') {
    const state = loadState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ encrypted: state.confidential || null }));
    return;
  }

  // PUT /api/confidential
  if (req.method === 'PUT' && url.pathname === '/api/confidential') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { encrypted } = JSON.parse(body);
    const state = loadState();
    state.confidential = encrypted;
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/stickies-height
  if (req.method === 'GET' && url.pathname === '/api/stickies-height') {
    const state = loadState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ height: state.stickyBoardHeight || 0 }));
    return;
  }

  // PUT /api/stickies-height
  if (req.method === 'PUT' && url.pathname === '/api/stickies-height') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { height } = JSON.parse(body);
    const state = loadState();
    state.stickyBoardHeight = height;
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/github-repos
  if (req.method === 'GET' && url.pathname === '/api/github-repos') {
    const state = loadState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.githubRepos || ['fleetdm/fleet']));
    return;
  }

  // POST /api/github-repos
  if (req.method === 'POST' && url.pathname === '/api/github-repos') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { repo } = JSON.parse(body);
    if (!repo || !repo.includes('/')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Format: owner/repo' }));
      return;
    }
    const state = loadState();
    if (!state.githubRepos) state.githubRepos = ['fleetdm/fleet'];
    if (!state.githubRepos.includes(repo)) {
      state.githubRepos.push(repo);
      saveState(state);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // DELETE /api/github-repos/:repo
  if (req.method === 'DELETE' && pathParts[0] === 'api' && pathParts[1] === 'github-repos' && pathParts[2]) {
    const repo = decodeURIComponent(pathParts.slice(2).join('/'));
    const state = loadState();
    state.githubRepos = (state.githubRepos || ['fleetdm/fleet']).filter(r => r !== repo);
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/github-users
  if (req.method === 'GET' && url.pathname === '/api/github-users') {
    const state = loadState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.githubUsers || []));
    return;
  }

  // POST /api/github-users
  if (req.method === 'POST' && url.pathname === '/api/github-users') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { username } = JSON.parse(body);
    if (!username) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Username required' }));
      return;
    }
    const state = loadState();
    if (!state.githubUsers) state.githubUsers = [];
    if (!state.githubUsers.includes(username)) {
      state.githubUsers.push(username);
      saveState(state);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // DELETE /api/github-users/:username
  if (req.method === 'DELETE' && pathParts[0] === 'api' && pathParts[1] === 'github-users' && pathParts[2]) {
    const username = decodeURIComponent(pathParts[2]);
    const state = loadState();
    state.githubUsers = (state.githubUsers || []).filter(u => u !== username);
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/github-prs
  if (req.method === 'GET' && url.pathname === '/api/github-prs') {
    const state = loadState();
    const users = state.githubUsers || [];
    const repos = state.githubRepos || ['fleetdm/fleet'];
    const results = {};

    for (const user of users) {
      let allPrs = [];
      for (const repo of repos) {
        try {
          const prData = await new Promise((resolve) => {
            execFile('gh', [
              'pr', 'list', '--repo', repo,
              '--assignee', user, '--state', 'open',
              '--json', 'number,title,url,author,createdAt,isDraft,reviewDecision,reviews,additions,deletions,files',
              '--limit', '50'
            ], { timeout: 15000 }, (err, stdout) => resolve(err ? '' : stdout.trim()));
          });
          if (prData) {
            const parsed = JSON.parse(prData).map(pr => ({ ...pr, repo }));
            allPrs.push(...parsed);
          }
        } catch {}
      }
      try {
        // Community drafts: draft PRs assigned to this user, authored by someone NOT in our users list
        const usersSet = new Set(users);
        results[user + ':community'] = allPrs.filter(pr =>
          pr.isDraft && pr.author && !usersSet.has(pr.author.login) && !pr.author.login.endsWith('[bot]')
        ).map(pr => ({
          number: pr.number, title: pr.title, url: pr.url, author: pr.author.login,
          createdAt: pr.createdAt, repo: pr.repo
        }));

        results[user] = allPrs.filter(pr => !pr.isDraft).map(pr => {
          const userReviews = (pr.reviews || []).filter(r => r.author && r.author.login === user);
          const userApproved = userReviews.some(r => r.state === 'APPROVED');
          const userCommented = userReviews.some(r => r.state === 'COMMENTED');
          let reviewStatus = 'pending';
          if (userApproved) reviewStatus = 'approved';
          else if (userCommented) reviewStatus = 'commented';
          // Compute line counts: total, test, prod
          const testPatterns = ['_test.', '.test.', '/test/', '__tests__', 'test_', '/tests/'];
          const files = pr.files || [];
          const testLines = files.reduce((sum, f) => {
            const isTest = testPatterns.some(p => (f.path || '').includes(p));
            return isTest ? sum + (f.additions || 0) + (f.deletions || 0) : sum;
          }, 0);
          const totalLines = (pr.additions || 0) + (pr.deletions || 0);
          const prodLines = totalLines - testLines;
          delete pr.reviews;
          delete pr.files;
          return { ...pr, reviewStatus, totalLines, prodLines, testLines };
        });
      } catch {
        results[user] = [];
      }
    }

    // Batch fetch file review progress via GraphQL
    const allPrNumbers = [];
    for (const user of users) {
      for (const pr of results[user]) allPrNumbers.push(pr.number);
    }
    if (allPrNumbers.length > 0) {
      try {
        // Build batch GraphQL query (max ~30 PRs per query)
        const prQueries = allPrNumbers.slice(0, 30).map((num, i) =>
          `pr${i}: pullRequest(number: ${num}) { number files(first: 100) { nodes { additions deletions viewerViewedState } } }`
        ).join('\n');
        const gqlResult = await new Promise((resolve) => {
          execFile('gh', ['api', 'graphql', '-f', `query={ repository(owner: "fleetdm", name: "fleet") { ${prQueries} } }`],
            { timeout: 20000 }, (err, stdout) => resolve(err ? '' : stdout.trim()));
        });
        if (gqlResult) {
          const gqlData = JSON.parse(gqlResult).data.repository;
          const reviewProgress = {};
          for (const key of Object.keys(gqlData)) {
            const pr = gqlData[key];
            const files = pr.files.nodes;
            const viewedFiles = files.filter(f => f.viewerViewedState === 'VIEWED');
            const viewedLines = viewedFiles.reduce((s, f) => s + f.additions + f.deletions, 0);
            const totalFileLines = files.reduce((s, f) => s + f.additions + f.deletions, 0);
            reviewProgress[pr.number] = {
              filesViewed: viewedFiles.length,
              filesTotal: files.length,
              linesViewed: viewedLines,
              linesTotal: totalFileLines
            };
          }
          // Attach to PR results
          for (const user of users) {
            for (const pr of results[user]) {
              if (reviewProgress[pr.number]) {
                pr.reviewProgress = reviewProgress[pr.number];
              }
            }
          }
        }
      } catch {}
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(results));
    return;
  }

  // POST /api/github-reassign
  if (req.method === 'POST' && url.pathname === '/api/github-reassign') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { prNumber, fromUser, toUser, repo } = JSON.parse(body);
    try {
      await new Promise((resolve, reject) => {
        execFile('gh', [
          'pr', 'edit', String(prNumber), '--repo', repo || 'fleetdm/fleet',
          '--add-assignee', toUser, '--remove-assignee', fromUser
        ], { timeout: 15000 }, (err) => err ? reject(err) : resolve());
      });
      console.log(`[pr] Reassigned #${prNumber}: ${fromUser} -> ${toUser}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // GET /api/release-anchor
  if (req.method === 'GET' && url.pathname === '/api/release-anchor') {
    const state = loadState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.releaseAnchor || null));
    return;
  }

  // POST /api/release-anchor
  if (req.method === 'POST' && url.pathname === '/api/release-anchor') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { date, serverVersion, fleetdVersion } = JSON.parse(body);
    const state = loadState();
    state.releaseAnchor = { date, serverVersion, fleetdVersion };
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/px-teams
  if (req.method === 'GET' && url.pathname === '/api/px-teams') {
    const state = loadState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.pxTeams || []));
    return;
  }

  // POST /api/px-teams
  if (req.method === 'POST' && url.pathname === '/api/px-teams') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { team } = JSON.parse(body);
    if (!team) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Team label required' }));
      return;
    }
    const state = loadState();
    if (!state.pxTeams) state.pxTeams = [];
    if (!state.pxTeams.includes(team)) {
      state.pxTeams.push(team);
      saveState(state);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // DELETE /api/px-teams/:team
  if (req.method === 'DELETE' && pathParts[0] === 'api' && pathParts[1] === 'px-teams' && pathParts[2]) {
    const team = decodeURIComponent(pathParts[2]);
    const state = loadState();
    state.pxTeams = (state.pxTeams || []).filter(t => t !== team);
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/px-issues
  if (req.method === 'GET' && url.pathname === '/api/px-issues') {
    const state = loadState();
    const teams = state.pxTeams || [];
    const results = {};
    const priorities = ['P0', 'P1', 'P2'];

    for (const team of teams) {
      results[team] = [];
      for (const priority of priorities) {
        try {
          const data = await new Promise((resolve) => {
            execFile('gh', [
              'issue', 'list', '--repo', 'fleetdm/fleet',
              '--label', team, '--label', priority,
              '--state', 'open',
              '--json', 'number,title,url,labels,assignees,createdAt,projectItems',
              '--limit', '50'
            ], { timeout: 15000 }, (err, stdout) => resolve(err ? '' : stdout.trim()));
          });
          if (data) {
            const issues = JSON.parse(data)
              .filter(i => {
                // Filter out issues in "In review" or "Awaiting QA" columns
                const statuses = (i.projectItems || []).map(p => (p.status || {}).name || '');
                return !statuses.some(s => s.includes('In review') || s.includes('Awaiting QA') || s.includes('Ready for release') || s.includes('Done') || s.includes('Confirm and celebrate'));
              })
              .map(i => {
                const statuses = (i.projectItems || []).map(p => (p.status || {}).name || '').filter(Boolean);
                return { ...i, priority, boardStatus: statuses[0] || '' };
              });
            results[team].push(...issues);
          }
        } catch {}
      }
      // Sort: P0 first, then P1, then P2
      results[team].sort((a, b) => a.priority.localeCompare(b.priority));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(results));
    return;
  }

  // GET /api/stickies
  if (req.method === 'GET' && url.pathname === '/api/stickies') {
    const state = loadState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.stickies || []));
    return;
  }

  // PUT /api/stickies
  if (req.method === 'PUT' && url.pathname === '/api/stickies') {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const state = loadState();
    state.stickies = JSON.parse(body);
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // PUT /api/note/:session_id
  if (req.method === 'PUT' && pathParts[0] === 'api' && pathParts[1] === 'note' && pathParts[2]) {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => resolve(data));
    });
    const { note } = JSON.parse(body);
    const sid = decodeURIComponent(pathParts[2]);
    const state = loadState();
    if (note) {
      state.notes[sid] = note;
    } else {
      delete state.notes[sid];
    }
    saveState(state);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
}

// ─── HTML Dashboard ──────────────────────────────────────────────────────────

function getDashboardHTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' rx='16' fill='%23fdf6e3'/><text x='44' y='70' font-family='monospace' font-size='56' font-weight='bold' text-anchor='middle' letter-spacing='-8'><tspan fill='%23268bd2'>t</tspan><tspan fill='%232aa198'>t</tspan></text></svg>">
<title>ttracker</title>
<style>
  /* Solarized palette */
  :root {
    --bg:       #fdf6e3;
    --bg-alt:   #eee8d5;
    --bg-border:#d3cdb8;
    --fg:       #586e75;
    --fg-dim:   #839496;
    --fg-muted: #93a1a1;
    --yellow:   #b58900;
    --orange:   #cb4b16;
    --red:      #dc322f;
    --magenta:  #d33682;
    --violet:   #6c71c4;
    --blue:     #268bd2;
    --cyan:     #2aa198;
    --green:    #859900;
  }
  body.dark {
    --bg:       #002b36;
    --bg-alt:   #073642;
    --bg-border:#586e75;
    --fg:       #839496;
    --fg-dim:   #657b83;
    --fg-muted: #586e75;
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: 'SF Mono', 'Menlo', 'Monaco', monospace;
    background: var(--bg);
    color: var(--fg);
    padding: 24px;
    font-size: 13px;
  }
  h1 {
    color: var(--blue);
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.5px;
  }
  h1 span { color: var(--cyan); }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 24px;
    padding-bottom: 16px;
    border-bottom: 2px solid var(--bg-alt);
  }
  .header-info { color: var(--fg-dim); font-size: 12px; }
  .header-info span { margin-left: 16px; }
  .refresh-btn {
    background: var(--cyan);
    color: var(--bg);
    border: none;
    border-radius: 6px;
    padding: 6px 14px;
    cursor: pointer;
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
  }
  .refresh-btn:hover { opacity: 0.85; }
  .refresh-btn:disabled { background: var(--fg-muted); }
  h2 {
    color: var(--blue);
    font-size: 15px;
    font-weight: 600;
    margin: 28px 0 12px;
    padding-left: 8px;
    border-left: 3px solid var(--blue);
  }
  .history-heading { color: var(--violet); border-left-color: var(--violet); }
  .count { color: var(--fg-muted); font-weight: 400; margin-left: 8px; }
  table {
    width: 100%;
    border-collapse: collapse;
    margin-bottom: 8px;
    border-radius: 6px;
    overflow: hidden;
  }
  th {
    text-align: left;
    padding: 10px 12px;
    background: var(--bg-alt);
    color: var(--fg);
    font-weight: 600;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    border-bottom: 2px solid var(--bg-border);
  }
  td {
    padding: 9px 12px;
    border-bottom: 1px solid var(--bg-alt);
    vertical-align: middle;
  }
  tr:hover { background: var(--bg-alt); }
  .badge-cell {
    color: var(--magenta);
    font-weight: 700;
  }
  .session-name { color: var(--fg); }
  .process-cell { color: var(--cyan); font-weight: 500; }
  .folder-cell { color: var(--yellow); font-size: 12px; }
  .session-id {
    color: var(--fg-muted);
    font-size: 11px;
    max-width: 200px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 500;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    display: inline-block;
  }
  .dot-running { background: var(--green); }
  .dot-missing { background: var(--red); }
  .dot-parked { background: var(--violet); }
  .dot-working { background: var(--orange); }
  .dot-waiting { background: var(--cyan); }
  .dot-killed { background: var(--orange); }
  .dot-no-claude { background: var(--fg-muted); }
  .dot-no-claude-running { background: var(--green); }
  .status-working { color: var(--orange); }
  .status-waiting { color: var(--cyan); }
  .status-missing { color: var(--red); }
  .status-parked { color: var(--violet); }
  .status-killed { color: var(--orange); }
  .status-no-claude { color: var(--fg-muted); }
  .status-no-claude-running { color: var(--green); }
  .btn {
    border: none;
    border-radius: 5px;
    padding: 4px 10px;
    cursor: pointer;
    font-family: inherit;
    font-size: 11px;
    font-weight: 600;
    transition: all 0.15s;
    color: var(--bg);
  }
  .btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .btn-focus { background: var(--green); }
  .btn-focus:hover:not(:disabled) { opacity: 0.85; }
  .btn-park { background: var(--orange); }
  .btn-park:hover:not(:disabled) { opacity: 0.85; }
  .btn-restore { background: var(--blue); }
  .btn-restore:hover:not(:disabled) { opacity: 0.85; }
  .empty-state {
    color: var(--fg-muted);
    padding: 24px;
    text-align: center;
    font-style: italic;
  }
  .parked-at { color: var(--violet); font-size: 12px; font-weight: 500; }
  .actions { white-space: nowrap; }
  .note-input {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 4px;
    color: var(--fg);
    font-family: inherit;
    font-size: 12px;
    padding: 3px 6px;
    width: 100%;
    min-width: 120px;
  }
  .badge-input {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 4px;
    color: var(--magenta);
    font-family: inherit;
    font-size: 13px;
    font-weight: 700;
    padding: 3px 6px;
    width: 100%;
    min-width: 80px;
  }
  .badge-input:hover { border-color: var(--magenta); }
  .badge-input:focus {
    outline: none;
    border-color: var(--magenta);
    background: var(--bg-alt);
  }
  .note-input:hover { border-color: var(--cyan); }
  .note-input:focus {
    outline: none;
    border-color: var(--blue);
    background: var(--bg-alt);
  }
  .new-session {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 16px;
  }
  .new-session input, .new-session select {
    background: var(--bg-alt);
    border: 1px solid var(--fg-muted);
    border-radius: 5px;
    color: var(--fg);
    font-family: inherit;
    font-size: 12px;
    padding: 5px 10px;
    width: 180px;
  }
  .new-session input:focus, .new-session select:focus {
    outline: none;
    border-color: var(--blue);
  }
  .btn-new {
    background: var(--blue);
    color: var(--bg);
    border: none;
    border-radius: 5px;
    padding: 6px 14px;
    cursor: pointer;
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
  }
  .btn-new:hover { opacity: 0.85; }
  .btn-new:disabled { opacity: 0.4; cursor: not-allowed; }
  .btn-delete { background: var(--red); }
  .btn-delete:hover { opacity: 0.85; }
  .theme-toggle {
    background: var(--bg-alt);
    border: 1px solid var(--fg-muted);
    border-radius: 6px;
    padding: 5px 12px;
    cursor: pointer;
    font-family: inherit;
    font-size: 14px;
    color: var(--fg);
    line-height: 1;
  }
  .theme-toggle:hover { border-color: var(--blue); }
  .gantt {
    display: flex;
    gap: 0;
    overflow-x: auto;
  }
  .gantt-sprint {
    flex: 1;
    min-width: 180px;
    border-right: 2px solid var(--bg-border);
    padding: 0;
  }
  .gantt-sprint:last-child { border-right: none; }
  .gantt-sprint.current { background: var(--bg-alt); }
  .gantt-header {
    padding: 10px 12px;
    border-bottom: 2px solid var(--bg-border);
    text-align: center;
    font-weight: 600;
    font-size: 12px;
  }
  .gantt-body { padding: 12px; }
  .gantt-item {
    padding: 8px 10px;
    border-radius: 4px;
    margin-bottom: 8px;
    font-size: 12px;
    font-weight: 600;
  }
  .gantt-item-server { background: var(--blue); color: #fdf6e3; }
  .gantt-item-fleetd { background: var(--cyan); color: #fdf6e3; }
  .gantt-item span { font-weight: 400; font-size: 11px; opacity: 0.85; }
  .col-grip {
    position: absolute; right: 0; top: 0; bottom: 0; width: 5px;
    cursor: col-resize; background: transparent;
  }
  .col-grip:hover, .col-grip.dragging { background: var(--blue); opacity: 0.4; }
  .tabs {
    display: flex;
    gap: 0;
    margin-bottom: 0;
    border-bottom: 2px solid var(--bg-alt);
  }
  .tab {
    padding: 8px 20px;
    cursor: pointer;
    font-family: inherit;
    font-size: 13px;
    font-weight: 600;
    color: var(--fg-muted);
    background: none;
    border: none;
    border-bottom: 3px solid transparent;
    margin-bottom: -2px;
  }
  .tab:hover { color: var(--fg); }
  .tab.active {
    color: var(--blue);
    border-bottom-color: var(--blue);
  }
  .tab-content { display: none; }
  .tab-content.active { display: block; }
  .top-panel {
    display: flex;
    gap: 16px;
    margin-bottom: 24px;
  }
  .top-controls {
    flex: 0 0 auto;
  }
  .sticky-board {
    position: relative;
    width: 100%;
    min-height: 150px;
    margin-bottom: 16px;
    background: var(--bg-alt);
    border: 2px dashed var(--bg-border);
    border-radius: 8px;
    cursor: crosshair;
    resize: vertical;
    overflow: hidden;
  }
  .sticky-board:empty::after {
    content: 'Click anywhere to add a sticky note';
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    color: var(--fg-muted);
    font-size: 12px;
    font-style: italic;
    pointer-events: none;
  }
  .sticky {
    position: absolute;
    min-width: 100px;
    min-height: 50px;
    padding: 20px 10px 10px;
    border-radius: 3px;
    font-size: 12px;
    cursor: grab;
    box-shadow: 2px 3px 8px rgba(0,0,0,0.2);
    user-select: none;
    color: #fdf6e3;
  }
  .sticky:active { cursor: grabbing; }
  .sticky.focused { outline: 2px solid var(--blue); }
  .sticky-resize {
    position: absolute;
    bottom: 0;
    right: 0;
    width: 14px;
    height: 14px;
    cursor: nwse-resize;
    opacity: 0.3;
  }
  .sticky-resize::after {
    content: '';
    position: absolute;
    bottom: 3px;
    right: 3px;
    width: 6px;
    height: 6px;
    border-right: 2px solid #fdf6e3;
    border-bottom: 2px solid #fdf6e3;
  }
  .sticky-resize:hover { opacity: 0.7; }
  .sticky-text {
    background: transparent;
    border: none;
    color: #fdf6e3;
    font-family: inherit;
    font-size: 12px;
    font-weight: 500;
    width: 100%;
    height: calc(100% - 22px);
    resize: none;
    cursor: text;
    outline: none;
  }
  .sticky-delete {
    position: absolute;
    top: 2px;
    right: 4px;
    background: none;
    border: none;
    font-size: 13px;
    cursor: pointer;
    color: #fdf6e3;
    opacity: 0.5;
    line-height: 1;
  }
  .sticky-delete:hover { opacity: 1; }
  .sticky-colors {
    position: absolute;
    top: 3px;
    left: 4px;
    display: flex;
    gap: 3px;
  }
  .sticky-color-btn {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    border: 1px solid rgba(255,255,255,0.4);
    cursor: pointer;
  }
  .sticky-color-btn:hover { border-color: #fdf6e3; }
  .modal-overlay {
    display: none;
    position: fixed;
    top: 0; left: 0; right: 0; bottom: 0;
    background: rgba(0,0,0,0.4);
    z-index: 100;
    justify-content: center;
    align-items: center;
  }
  .modal-overlay.active { display: flex; }
  .modal {
    background: var(--bg);
    border: 2px solid var(--red);
    border-radius: 8px;
    padding: 24px;
    max-width: 420px;
    width: 90%;
  }
  .modal h3 {
    color: var(--red);
    font-size: 15px;
    margin-bottom: 12px;
  }
  .modal p {
    color: var(--fg);
    font-size: 13px;
    margin-bottom: 8px;
  }
  .modal .badge-name {
    color: var(--magenta);
    font-weight: 700;
  }
  .modal-actions {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
    margin-top: 20px;
  }
  .btn-cancel { background: var(--fg-muted); }
  .btn-cancel:hover { opacity: 0.85; }
  .btn-confirm-delete { background: var(--red); }
  .btn-confirm-delete:hover { opacity: 0.85; }
</style>
</head>
<body>

<div class="header">
  <div>
    <h1>t<span>tracker</span></h1>
    <div class="tabs" style="margin:0;border:none">
      <button class="tab active" onclick="switchTab('sessions')">Sessions</button>
      <button class="tab" onclick="switchTab('notes')">Notes</button>
      <button class="tab" onclick="switchTab('prs')">PR Assignees</button>
      <button class="tab" onclick="switchTab('px')">PX Teams</button>
      <button class="tab" onclick="switchTab('releases')">Releases</button>
      <button class="tab" onclick="switchTab('alerts')">&#128276; Alerts</button>
      <button class="tab" onclick="switchTab('confidential')" style="color:var(--red)">&#128274; Confidential</button>
    </div>
  </div>
  <div>
    <button class="theme-toggle" onclick="toggleTheme()" id="theme-btn" title="Toggle light/dark">&#9789; Dark</button>
  </div>
</div>

<div id="tab-sessions" class="tab-content active">

<div class="header-info" style="margin-bottom:16px">
  <span id="snapshot-time"></span>
  <span id="session-counts"></span>
  <button class="refresh-btn" onclick="forceSnapshot()">Snapshot Now</button>
  <button class="refresh-btn" onclick="minimizeAll()">Minimize All</button>
</div>

<div class="top-panel">
<div class="top-controls">

<div class="new-session">
  <input id="new-badge" type="text" placeholder="session name (optional)" onkeydown="if(event.key==='Enter')document.getElementById('new-btn').click()" />
  <button id="new-btn" class="btn-new" onclick="newSession()">+ New Claude Session</button>
</div>

<div class="new-session">
  <input id="search-input" type="text" placeholder="Search all Claude sessions..." style="width:350px" onkeydown="if(event.key==='Enter')searchSessions()" />
  <button id="search-btn" class="btn-new" style="background:#6c71c4" onclick="searchSessions()">Search</button>
  <button id="search-cancel" class="btn-new" style="background:#dc322f;display:none" onclick="cancelSearch()">Cancel</button>
  <button id="search-clear" class="btn-new" style="background:#93a1a1;display:none" onclick="clearSearch()">Clear</button>
  <span id="search-status" style="color:#93a1a1;font-size:12px;margin-left:8px"></span>
</div>
<div id="search-results" style="display:none;margin-bottom:24px">
  <h2 style="color:#6c71c4;border-left-color:#6c71c4">Search Results <span class="count" id="result-count"></span></h2>
  <table>
    <thead>
      <tr>
        <th>Location</th>
        <th>Name</th>
        <th>Description</th>
        <th>Match</th>
        <th>Action</th>
      </tr>
    </thead>
    <tbody id="search-body"></tbody>
  </table>
</div>

<div class="new-session">
  <select id="import-project" style="background:#eee8d5;border:1px solid #93a1a1;border-radius:5px;color:#586e75;font-family:inherit;font-size:12px;padding:5px 10px;min-width:250px">
    <option value="">Loading projects...</option>
  </select>
  <button id="import-btn" class="btn-new" style="background:#b58900" onclick="importSessions()">Import Sessions</button>
  <span id="import-status" style="color:#93a1a1;font-size:12px;margin-left:8px"></span>
</div>



</div>
</div>

<h2>Active Sessions <span class="count" id="active-count"></span></h2>
<table>
  <thead>
    <tr>
      <th style="width:50px">#</th>
      <th>Name</th>
      <th>Description</th>
      <th>Folder</th>
      <th>Note</th>
      <th>Process</th>
      <th>Claude Session</th>
      <th>Status</th>
      <th style="width:200px">Action</th>
    </tr>
  </thead>
  <tbody id="active-body"></tbody>
</table>

<h2 class="history-heading">Parked Sessions <span class="count" id="history-count"></span>
  <span style="font-size:11px;font-weight:400;margin-left:12px">Sort:
    <button class="btn" style="background:var(--fg-muted);font-size:10px;padding:2px 8px" onclick="sortHistory('date')">Recent</button>
    <button class="btn" style="background:var(--fg-muted);font-size:10px;padding:2px 8px" onclick="sortHistory('size')">Size</button>
  </span>
</h2>
<table>
  <thead>
    <tr>
      <th style="width:50px">#</th>
      <th>Name</th>
      <th>Description</th>
      <th>Folder</th>
      <th>Note</th>
      <th>Claude Session</th>
      <th style="width:100px">Size <span id="history-total-size" style="font-weight:400;color:var(--orange)"></span></th>
      <th>Parked At</th>
      <th>Status</th>
      <th style="width:100px">Action</th>
    </tr>
  </thead>
  <tbody id="history-body"></tbody>
</table>

</div>

<div id="tab-notes" class="tab-content">
  <div id="sticky-board" class="sticky-board" style="min-height:400px" onclick="onBoardClick(event)"></div>
</div>

<div id="tab-prs" class="tab-content">
  <div class="new-session" style="margin-bottom:8px">
    <input id="gh-repo-input" type="text" placeholder="owner/repo (e.g. fleetdm/fleet)" style="width:250px" onkeydown="if(event.key==='Enter')addGhRepo()" />
    <button class="btn-new" style="background:var(--violet)" onclick="addGhRepo()">Add Repo</button>
    <span id="gh-repos-list" style="font-size:11px;margin-left:8px"></span>
  </div>
  <div class="new-session" style="margin-bottom:16px">
    <input id="gh-user-input" type="text" placeholder="GitHub username" style="width:200px" onkeydown="if(event.key==='Enter')addGhUser()" />
    <button class="btn-new" onclick="addGhUser()">Add User</button>
    <button class="refresh-btn" onclick="refreshPRs()" id="pr-refresh-btn">Refresh PRs</button>
    <span id="pr-status" style="color:var(--fg-muted);font-size:12px;margin-left:8px"></span>
  </div>
  <div id="pr-sections"></div>
</div>

<div id="tab-px" class="tab-content">
  <div class="new-session" style="margin-bottom:16px">
    <input id="px-team-input" type="text" placeholder="Team label (e.g. #g-orchestration)" style="width:280px" onkeydown="if(event.key==='Enter')addPxTeam()" />
    <button class="btn-new" onclick="addPxTeam()">Add Team</button>
    <button class="refresh-btn" onclick="refreshPX()" id="px-refresh-btn">Refresh</button>
    <span id="px-status" style="color:var(--fg-muted);font-size:12px;margin-left:8px"></span>
  </div>
  <div id="px-sections"></div>
</div>

<div id="tab-releases" class="tab-content">
  <div style="margin-bottom:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px">
    <span style="font-weight:600;color:var(--fg)">Anchor:</span>
    <label style="color:var(--fg-muted)">First Monday
      <input id="rel-anchor-date" type="date" style="width:140px;margin-left:4px" />
    </label>
    <label style="color:var(--fg-muted)">Fleet
      <input id="rel-anchor-server" type="text" placeholder="5.1.0" style="width:70px;margin-left:4px;text-align:center" />
    </label>
    <label style="color:var(--fg-muted)">fleetd
      <input id="rel-anchor-fleetd" type="text" placeholder="1.64.0" style="width:70px;margin-left:4px;text-align:center" />
    </label>
    <button class="btn" style="background:var(--green)" onclick="setReleaseAnchor()">Set</button>
    <span style="color:var(--bg-border)">|</span>
    <button class="refresh-btn" onclick="refreshReleases()" id="rel-refresh-btn">Refresh</button>
    <span style="color:var(--fg)">
      Sprints:
      <button class="btn" style="background:var(--fg-muted);font-size:11px;padding:1px 8px" onclick="changeSprintCount(-1)">-</button>
      <span id="sprint-count-display" style="font-weight:600"></span>
      <button class="btn" style="background:var(--fg-muted);font-size:11px;padding:1px 8px" onclick="changeSprintCount(1)">+</button>
    </span>
    <span id="rel-status" style="color:var(--fg-muted);font-size:12px"></span>
  </div>
  <div id="rel-gantt"></div>
</div>

<div id="tab-alerts" class="tab-content">
  <div class="new-session" style="margin-bottom:16px">
    <span style="font-weight:600;color:var(--fg)">Cadence:</span>
    <input id="alert-cadence" type="number" min="1" max="1440" value="60" style="width:60px;text-align:center" />
    <span style="color:var(--fg-muted);font-size:12px">minutes</span>
    <button class="btn" style="background:var(--green)" id="alert-start-btn" onclick="startAlerts()">Start</button>
    <button class="btn" style="background:var(--red)" id="alert-stop-btn" onclick="stopAlerts()" disabled>Stop</button>
    <button class="refresh-btn" id="alert-run-btn" onclick="runAlertNow()">Run Now</button>
    <button class="btn" style="background:var(--red)" id="alert-clear-btn" onclick="clearAlerts()">Clear</button>
    <span id="alert-status" style="font-size:12px;margin-left:12px;color:var(--fg-muted)"></span>
  </div>
  <div id="alert-log" style="background:var(--bg-alt);border-radius:6px;padding:16px;min-height:200px;font-size:12px;overflow-y:auto;resize:vertical;height:500px">
    <p class="empty-state">No alerts yet. Set cadence and press Start.</p>
  </div>
</div>

<div id="tab-confidential" class="tab-content">
  <div id="conf-locked" style="text-align:center;padding:40px">
    <div style="font-size:48px;margin-bottom:16px">&#128274;</div>
    <p style="color:var(--fg);margin-bottom:16px">This content is encrypted. Enter your password to unlock.</p>
    <div class="new-session" style="justify-content:center">
      <input id="conf-password" type="password" placeholder="Password" style="width:200px" autocomplete="off" data-1p-ignore="true" data-lpignore="true" onkeydown="if(event.key==='Enter')unlockConfidential()" />
      <button class="btn-new" style="background:var(--red)" onclick="unlockConfidential()">Unlock</button>
    </div>
    <p id="conf-error" style="color:var(--red);font-size:12px;margin-top:8px"></p>
    <p id="conf-first-time" style="color:var(--fg-muted);font-size:11px;margin-top:8px;display:none">First time? This password will be used to encrypt your notes. Remember it.</p>
  </div>
  <div id="conf-unlocked" style="display:none">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
      <span style="color:var(--green);font-weight:600">&#128275; Unlocked</span>
      <div>
        <button class="btn" style="background:var(--fg-muted)" onclick="showChangePassword()">Change Password</button>
        <button class="btn" style="background:var(--red)" onclick="lockConfidential()">&#128274; Lock</button>
      </div>
    </div>
    <div id="conf-change-pw" style="display:none;margin-bottom:12px;padding:12px;background:var(--bg-alt);border-radius:6px">
      <div style="font-weight:600;margin-bottom:8px;color:var(--orange)">Change Password</div>
      <div class="new-session" style="margin-bottom:0">
        <input id="conf-new-pw" type="password" placeholder="New password" style="width:200px" autocomplete="off" data-1p-ignore="true" data-lpignore="true" onkeydown="if(event.key==='Enter')changeConfPassword()" />
        <input id="conf-new-pw2" type="password" placeholder="Confirm new password" style="width:200px" autocomplete="off" data-1p-ignore="true" data-lpignore="true" onkeydown="if(event.key==='Enter')changeConfPassword()" />
        <button class="btn" style="background:var(--orange)" onclick="changeConfPassword()">Change</button>
        <button class="btn btn-cancel" onclick="hideChangePassword()">Cancel</button>
        <span id="conf-pw-error" style="color:var(--red);font-size:12px;margin-left:8px"></span>
      </div>
    </div>
    <textarea id="conf-textarea" style="width:100%;min-height:200px;background:var(--bg-alt);color:var(--fg);border:2px solid var(--red);border-radius:6px;padding:12px;font-family:inherit;font-size:13px;resize:vertical" oninput="saveConfidential()"></textarea>
    <div style="margin-top:16px;display:flex;align-items:center;gap:8px;margin-bottom:8px">
      <span style="font-weight:600;color:var(--fg)">Encrypted Table</span>
      <button class="btn" style="background:var(--green);font-size:10px;padding:2px 8px" onclick="addConfCol()">+ Column</button>
      <button class="btn" style="background:var(--green);font-size:10px;padding:2px 8px" onclick="addConfRow()">+ Row</button>
      <button class="btn" style="background:var(--red);font-size:10px;padding:2px 8px" onclick="removeConfCol()">- Column</button>
      <button class="btn" style="background:var(--red);font-size:10px;padding:2px 8px" onclick="removeConfRow()">- Row</button>
    </div>
    <div style="overflow:auto;resize:both;min-height:150px;max-height:500px;border:2px solid var(--red);border-radius:6px;background:var(--bg-alt)">
      <table id="conf-table" style="border-collapse:collapse;width:100%"></table>
    </div>
  </div>
</div>

<div id="delete-modal" class="modal-overlay">
  <div class="modal">
    <h3>Delete Session Forever</h3>
    <p>Remove <span class="badge-name" id="modal-badge"></span> from ttracker.</p>
    <p>Session data: <span id="modal-size" style="font-weight:600"></span></p>
    <div class="modal-actions">
      <button class="btn btn-cancel" onclick="closeModal()">Cancel</button>
      <button class="btn btn-confirm-delete" id="modal-confirm">Remove from ttracker</button>
      <button class="btn btn-confirm-delete" id="modal-confirm-all" style="background:var(--red)">Delete with Claude data</button>
    </div>
  </div>
</div>

<div id="park-modal" class="modal-overlay">
  <div class="modal" style="border-color: var(--orange)">
    <h3 style="color: var(--orange)">Park Session</h3>
    <p>This will close the terminal for <span class="badge-name" id="park-modal-badge"></span> and save it to the parked list.</p>
    <p>Session data: <span id="park-modal-size" style="font-weight:600"></span></p>
    <p>You can restore it anytime from the Parked Sessions table.</p>
    <div class="modal-actions">
      <button class="btn btn-cancel" onclick="closeParkModal()">Cancel</button>
      <button class="btn btn-park" id="park-modal-confirm">Park</button>
    </div>
  </div>
</div>

<div id="reassign-modal" class="modal-overlay">
  <div class="modal" style="border-color: var(--green)">
    <h3 style="color: var(--green)">Reassign PR</h3>
    <p>Reassign <span class="badge-name" id="reassign-pr"></span> to <span class="badge-name" id="reassign-to"></span>?</p>
    <div class="modal-actions">
      <button class="btn btn-cancel" onclick="closeReassignModal()">Cancel</button>
      <button class="btn btn-focus" id="reassign-confirm">Yes, Reassign</button>
    </div>
  </div>
</div>

<div id="sticky-delete-modal" class="modal-overlay">
  <div class="modal" style="border-color: var(--red)">
    <h3 style="color: var(--red)">Delete Sticky Note</h3>
    <p>Are you sure?</p>
    <div class="modal-actions">
      <button class="btn btn-cancel" onclick="closeStickyDeleteModal()">Cancel</button>
      <button class="btn btn-confirm-delete" id="sticky-delete-confirm">Delete</button>
    </div>
  </div>
</div>

<script>
const API = '';
let refreshTimer;

function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = s || '';
  return d.innerHTML;
}

function escapeAttr(s) {
  return (s || '').replace(/'/g, '&#39;').replace(/"/g, '&quot;');
}

function statusDot(status) {
  const labels = { working: 'claude busy', waiting: 'claude ready', missing: 'missing', killed: 'killed', parked: 'parked', 'no-claude': 'idle', 'no-claude-running': 'running' };
  return '<span class="status status-' + status + '"><span class="dot dot-' + status + '"></span>' + (labels[status] || status) + '</span>';
}

async function fetchSessions() {
  try {
    const res = await fetch(API + '/api/sessions');
    return await res.json();
  } catch { return { timestamp: '?', sessions: [], session_count: 0 }; }
}

async function fetchHistory() {
  try {
    const res = await fetch(API + '/api/history');
    return await res.json();
  } catch { return []; }
}

function renderActive(data) {
  const el = document.getElementById('active-body');
  const sessions = data.sessions;
  document.getElementById('active-count').textContent = '(' + sessions.length + ')';
  document.getElementById('snapshot-time').textContent = 'Snapshot: ' + (data.timestamp || '?');

  const running = sessions.filter(s => s.status === 'running').length;
  const missing = sessions.filter(s => s.status === 'missing').length;
  document.getElementById('session-counts').textContent = running + ' running, ' + missing + ' missing';

  if (sessions.length === 0) {
    el.innerHTML = '<tr><td colspan="9" class="empty-state">No sessions found</td></tr>';
    return;
  }

  el.innerHTML = sessions.map((s, i) => {
    const isTtracker = s.session_name.includes('server.js') || (s.badge || '').toLowerCase() === 'ttracker';
    let action = '';
    if (s.status === 'working' || s.status === 'waiting' || s.status === 'no-claude' || s.status === 'no-claude-running') {
      action = '<button class="btn btn-focus" onclick="focusSession(\\'' + s.iterm_uuid + '\\')">Focus</button>';
      if (!isTtracker) {
        action += ' <button class="btn btn-park" onclick="parkSession(\\'' + s.iterm_uuid + '\\', \\'' + escapeAttr(s.badge) + '\\', ' + (s.file_size || 0) + ')">Park</button>';
      }
    } else if (s.status === 'missing') {
      action = '<button class="btn btn-restore" onclick="restoreSession(\\'' + s.claude_session_id + '\\')">Restore</button>'
        + ' <button class="btn btn-park" onclick="parkMissing(\\'' + s.claude_session_id + '\\')">Park</button>';
    } else if (s.status === 'killed') {
      action = '<button class="btn btn-restore" onclick="restoreKilled(\\'' + s.iterm_uuid + '\\')">Restore</button>'
        + ' <button class="btn btn-park" onclick="parkMissing(\\'' + s.iterm_uuid + '\\')">Park</button>';
    }
    const noteKey = s.claude_session_id || s.iterm_uuid;
    const noteVal = escapeHtml(s.note);
    const folder = s.cwd ? s.cwd.replace(/^\\/Users\\/[^\\/]+\\//, '~/') : '';
    return '<tr>'
      + '<td>' + (i + 1) + '</td>'
      + '<td><input class="badge-input" value="' + escapeHtml(s.badge) + '" placeholder="name" '
      + 'onblur="saveBadge(\\'' + (s.claude_session_id || s.iterm_uuid) + '\\', this.value, \\'' + s.iterm_uuid + '\\')" '
      + 'onkeydown="if(event.key===\\'Enter\\')this.blur()" /></td>'
      + '<td>' + escapeHtml(s.session_name) + '</td>'
      + '<td class="folder-cell">' + escapeHtml(folder) + '</td>'
      + '<td><input class="note-input" value="' + noteVal + '" placeholder="..." '
      + 'onblur="saveNote(\\'' + noteKey + '\\', this.value)" '
      + 'onkeydown="if(event.key===\\'Enter\\')this.blur()" /></td>'
      + '<td class="process-cell">' + escapeHtml(s.process) + '</td>'
      + '<td class="session-id">' + escapeHtml(s.claude_session_id) + '</td>'
      + '<td>' + statusDot(s.status) + '</td>'
      + '<td class="actions">' + action + '</td>'
      + '</tr>';
  }).join('');
}

let historySortMode = 'date';
let lastHistoryEntries = [];

function sortHistory(mode) {
  historySortMode = mode;
  renderHistory(lastHistoryEntries);
}

function renderHistory(entries) {
  lastHistoryEntries = entries;
  const el = document.getElementById('history-body');
  document.getElementById('history-count').textContent = '(' + entries.length + ')';
  const totalSize = entries.reduce((sum, h) => sum + (h.file_size || 0), 0);
  document.getElementById('history-total-size').textContent = totalSize ? '(' + formatFileSize(totalSize) + ')' : '';

  if (entries.length === 0) {
    el.innerHTML = '<tr><td colspan="10" class="empty-state">No parked sessions</td></tr>';
    return;
  }

  // Sort entries
  const sorted = [...entries].sort((a, b) => {
    if (historySortMode === 'size') return (b.file_size || 0) - (a.file_size || 0);
    return (b.parked_at || '').localeCompare(a.parked_at || '');
  });

  el.innerHTML = sorted.map((h, i) => {
    const hKey = h.claude_session_id || h.iterm_uuid;
    let action = '';
    if (h.status === 'running') {
      action = '<span style="color:#859900;font-size:12px">open</span>';
    } else {
      action = '<button class="btn btn-restore" onclick="restoreFromHistory(\\'' + hKey + '\\')">Restore</button>'
        + ' <button class="btn btn-delete" onclick="confirmDelete(\\'' + hKey + '\\', \\'' + escapeAttr(h.badge) + '\\', ' + (h.file_size || 0) + ')">Delete</button>';
    }
    const noteVal = escapeHtml(h.note);
    const folder = h.cwd ? h.cwd.replace(/^\\/Users\\/[^\\/]+\\//, '~/') : '';
    return '<tr>'
      + '<td>' + (i + 1) + '</td>'
      + '<td><input class="badge-input" value="' + escapeHtml(h.badge) + '" placeholder="name" '
      + 'onblur="saveBadge(\\'' + hKey + '\\', this.value, \\'\\')" '
      + 'onkeydown="if(event.key===\\'Enter\\')this.blur()" /></td>'
      + '<td>' + escapeHtml(h.session_name) + '</td>'
      + '<td class="folder-cell">' + escapeHtml(folder) + '</td>'
      + '<td><input class="note-input" value="' + noteVal + '" placeholder="..." '
      + 'onblur="saveNote(\\'' + hKey + '\\', this.value)" '
      + 'onkeydown="if(event.key===\\'Enter\\')this.blur()" /></td>'
      + '<td class="session-id">' + escapeHtml(h.claude_session_id) + '</td>'
      + '<td style="font-size:11px;color:' + (h.file_size > 5242880 ? 'var(--orange)' : 'var(--fg-muted)') + '">' + formatFileSize(h.file_size || 0) + '</td>'
      + '<td class="parked-at">' + escapeHtml(h.parked_at) + '</td>'
      + '<td>' + statusDot(h.status) + '</td>'
      + '<td class="actions">' + action + '</td>'
      + '</tr>';
  }).join('');
}

async function refresh() {
  // Skip refresh if user is typing in a note field
  if (document.activeElement && (document.activeElement.classList.contains('note-input') || document.activeElement.classList.contains('badge-input'))) return;
  const [sessions, history] = await Promise.all([fetchSessions(), fetchHistory()]);
  renderActive(sessions);
  renderHistory(history);
}

function confirmDelete(sessionId, badge, fileSize) {
  const modal = document.getElementById('delete-modal');
  document.getElementById('modal-badge').textContent = badge || sessionId.slice(0, 12) + '...';
  document.getElementById('modal-size').textContent = fileSize ? formatFileSize(fileSize) : 'none';
  const btnAll = document.getElementById('modal-confirm-all');
  btnAll.style.display = fileSize ? '' : 'none';
  document.getElementById('modal-confirm').onclick = async function() {
    await fetch(API + '/api/delete-history/' + encodeURIComponent(sessionId), { method: 'DELETE' });
    closeModal();
    await refresh();
  };
  btnAll.onclick = function() {
    closeModal();
    confirmDeleteWithData(sessionId, badge, fileSize);
  };
  modal.classList.add('active');
}

function confirmDeleteWithData(sessionId, badge, fileSize) {
  const modal = document.getElementById('delete-modal');
  document.getElementById('modal-badge').textContent = badge || sessionId.slice(0, 12) + '...';
  document.getElementById('modal-size').innerHTML = '<span style="color:var(--red)">' + formatFileSize(fileSize) + ' will be permanently deleted from ~/.claude/</span>';
  document.getElementById('modal-confirm').style.display = 'none';
  document.getElementById('modal-confirm-all').style.display = '';
  document.getElementById('modal-confirm-all').textContent = 'Yes, Delete Everything';
  document.getElementById('modal-confirm-all').onclick = async function() {
    await fetch(API + '/api/delete-history/' + encodeURIComponent(sessionId) + '?deleteFile=1', { method: 'DELETE' });
    closeModal();
    await refresh();
  };
  modal.classList.add('active');
}

function formatFileSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function closeModal() {
  document.getElementById('delete-modal').classList.remove('active');
  document.getElementById('modal-confirm').style.display = '';
  document.getElementById('modal-confirm').textContent = 'Remove from ttracker';
  document.getElementById('modal-confirm-all').textContent = 'Delete with Claude data';
}

let searchAbort = null;

async function searchSessions() {
  const input = document.getElementById('search-input');
  const query = input.value.trim();
  if (!query) return;

  const btn = document.getElementById('search-btn');
  const cancel = document.getElementById('search-cancel');
  const status = document.getElementById('search-status');
  const resultsDiv = document.getElementById('search-results');
  const body = document.getElementById('search-body');
  const countEl = document.getElementById('result-count');

  btn.disabled = true;
  cancel.style.display = '';
  searchAbort = new AbortController();

  // Phase 1: Surface search
  status.textContent = 'Searching badges, names, notes...';
  try {
    const res = await fetch(API + '/api/search?q=' + encodeURIComponent(query), { signal: searchAbort.signal });
    const data = await res.json();
    renderSearchResults(data.results, body, countEl);
    resultsDiv.style.display = '';

    if (data.results.length > 0) {
      status.textContent = 'Found in surface search. Going deeper...';
    } else {
      status.textContent = 'Not in surface. Searching conversation messages...';
    }

    // Phase 2: Deep search
    const res2 = await fetch(API + '/api/search?q=' + encodeURIComponent(query) + '&deep=1', { signal: searchAbort.signal });
    const data2 = await res2.json();
    renderSearchResults(data2.results, body, countEl);
    status.textContent = data2.results.length + ' result(s) found across ' + data2.searched + ' sessions.';
  } catch (e) {
    if (e.name === 'AbortError') {
      status.textContent = 'Search cancelled.';
    } else {
      status.textContent = 'Search error.';
    }
  }

  btn.disabled = false;
  cancel.style.display = 'none';
  document.getElementById('search-clear').style.display = '';
  searchAbort = null;
}

function cancelSearch() {
  if (searchAbort) searchAbort.abort();
}

function clearSearch() {
  document.getElementById('search-results').style.display = 'none';
  document.getElementById('search-status').textContent = '';
  document.getElementById('search-clear').style.display = 'none';
  document.getElementById('search-input').value = '';
}

function renderSearchResults(results, body, countEl) {
  countEl.textContent = '(' + results.length + ')';
  if (results.length === 0) {
    body.innerHTML = '<tr><td colspan="5" class="empty-state">No matches found</td></tr>';
    return;
  }
  body.innerHTML = results.map(r => {
    const key = r.claude_session_id || r.iterm_uuid;
    const action = r.location === 'Parked Sessions'
      ? '<button class="btn btn-restore" onclick="restoreFromHistory(\\'' + key + '\\')">Restore</button>'
      : '<button class="btn btn-focus" onclick="focusSession(\\'' + r.iterm_uuid + '\\')">Focus</button>';
    return '<tr>'
      + '<td><span style="color:' + (r.location === 'Active Sessions' ? '#859900' : '#6c71c4') + ';font-weight:600">' + escapeHtml(r.location) + '</span></td>'
      + '<td class="badge-cell">' + escapeHtml(r.badge) + '</td>'
      + '<td>' + escapeHtml(r.session_name).substring(0, 50) + '</td>'
      + '<td style="font-size:12px;color:#586e75;max-width:300px;overflow:hidden;text-overflow:ellipsis">' + escapeHtml(r.match) + '</td>'
      + '<td class="actions">' + action + '</td>'
      + '</tr>';
  }).join('');
}

async function newSession() {
  const btn = document.getElementById('new-btn');
  const input = document.getElementById('new-badge');
  const badge = input.value.trim();
  btn.disabled = true;
  btn.textContent = 'Opening...';
  await fetch(API + '/api/new-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ badge })
  });
  input.value = '';
  btn.textContent = '+ New Claude Session';
  btn.disabled = false;
  await refresh();
}

async function minimizeAll() {
  await fetch(API + '/api/minimize-all', { method: 'POST' });
}

async function forceSnapshot() {
  const btn = document.querySelector('.refresh-btn');
  btn.textContent = 'Snapshotting...';
  btn.disabled = true;
  await fetch(API + '/api/snapshot', { method: 'POST' });
  await refresh();
  btn.textContent = 'Snapshot Now';
  btn.disabled = false;
}

async function saveBadge(sessionId, badge, itermUuid) {
  await fetch(API + '/api/badge/' + encodeURIComponent(sessionId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ badge: badge.trim(), iterm_uuid: itermUuid })
  });
}

async function saveNote(sessionId, note) {
  await fetch(API + '/api/note/' + encodeURIComponent(sessionId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: note.trim() })
  });
}

async function focusSession(itermUuid) {
  await fetch(API + '/api/focus/' + encodeURIComponent(itermUuid), { method: 'POST' });
}

function parkSession(itermUuid, badge, fileSize) {
  const modal = document.getElementById('park-modal');
  document.getElementById('park-modal-badge').textContent = badge || itermUuid.slice(0, 12) + '...';
  document.getElementById('park-modal-size').textContent = fileSize ? formatFileSize(fileSize) : 'N/A';
  document.getElementById('park-modal-confirm').onclick = async function() {
    closeParkModal();
    await fetch(API + '/api/park/' + encodeURIComponent(itermUuid), { method: 'POST' });
    await refresh();
  };
  modal.classList.add('active');
}

function closeParkModal() {
  document.getElementById('park-modal').classList.remove('active');
}

async function parkMissing(sessionId) {
  await fetch(API + '/api/park-missing/' + encodeURIComponent(sessionId), { method: 'POST' });
  await refresh();
}

async function restoreSession(sessionId) {
  await fetch(API + '/api/restore/' + encodeURIComponent(sessionId), { method: 'POST' });
  setTimeout(refresh, 3000);
}

async function restoreFromHistory(sessionId) {
  await fetch(API + '/api/restore-history/' + encodeURIComponent(sessionId), { method: 'POST' });
  await refresh();
}

async function restoreKilled(itermUuid) {
  await fetch(API + '/api/restore-killed/' + encodeURIComponent(itermUuid), { method: 'POST' });
  await refresh();
}

async function loadProjects() {
  try {
    const res = await fetch(API + '/api/projects');
    const projects = await res.json();
    const sel = document.getElementById('import-project');
    sel.innerHTML = projects.map(p =>
      '<option value="' + escapeHtml(p.dir) + '">' + escapeHtml(p.label) + ' (' + p.count + ' sessions)</option>'
    ).join('');
  } catch {}
}

async function importSessions() {
  const sel = document.getElementById('import-project');
  const btn = document.getElementById('import-btn');
  const status = document.getElementById('import-status');
  const projectDir = sel.value;
  if (!projectDir) return;

  btn.disabled = true;
  btn.textContent = 'Importing...';
  status.textContent = '';

  try {
    const res = await fetch(API + '/api/import-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir })
    });
    const data = await res.json();
    if (data.ok) {
      status.textContent = 'Imported ' + data.imported + ' new sessions (' + data.skipped + ' already tracked).';
      await refresh();
    } else {
      status.textContent = 'Error: ' + data.error;
    }
  } catch (e) {
    status.textContent = 'Error: ' + e.message;
  }

  btn.textContent = 'Import Sessions';
  btn.disabled = false;
}

function toggleTheme() {
  const body = document.body;
  const btn = document.getElementById('theme-btn');
  body.classList.toggle('dark');
  const isDark = body.classList.contains('dark');
  btn.innerHTML = isDark ? '&#9788; Light' : '&#9789; Dark';
  localStorage.setItem('tt-theme', isDark ? 'dark' : 'light');
}

// Restore saved theme
if (localStorage.getItem('tt-theme') === 'dark') {
  document.body.classList.add('dark');
  document.getElementById('theme-btn').innerHTML = '&#9788; Light';
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(el => el.classList.remove('active'));
  document.getElementById('tab-' + tabName).classList.add('active');
  document.querySelector('.tab[onclick*="' + tabName + '"]').classList.add('active');
  localStorage.setItem('tt-active-tab', tabName);
}

// Restore saved tab
if (localStorage.getItem('tt-active-tab')) {
  switchTab(localStorage.getItem('tt-active-tab'));
}

// Restore saved board height
(async function() {
  try {
    const res = await fetch(API + '/api/stickies-height');
    const { height } = await res.json();
    if (height) document.getElementById('sticky-board').style.height = height + 'px';
  } catch {}
})();

// Save board height on resize
new ResizeObserver(() => {
  const board = document.getElementById('sticky-board');
  if (board.style.display !== 'none') {
    const h = board.offsetHeight;
    if (h > 0) fetch(API + '/api/stickies-height', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ height: h })
    });
  }
}).observe(document.getElementById('sticky-board'));

// ─── Sticky Notes ────────────────────────────────────────────────
let stickies = [];
let dragTarget = null;
let dragOffset = { x: 0, y: 0 };
let resizeTarget = null;
let focusedStickyId = null;

document.addEventListener('click', function(e) {
  if (!e.target.closest('.sticky')) {
    focusedStickyId = null;
    document.querySelectorAll('.sticky.focused').forEach(el => el.classList.remove('focused'));
  }
});

document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    closeModal();
    closeParkModal();
    closeStickyDeleteModal();
    closeReassignModal();
  }
  if (e.key === 'z' && (e.metaKey || e.ctrlKey) && document.activeElement.tagName !== 'TEXTAREA' && document.activeElement.tagName !== 'INPUT') {
    undoDeleteSticky();
    e.preventDefault();
  }
  if (e.key === 'Enter' && document.activeElement.tagName !== 'TEXTAREA' && document.activeElement.tagName !== 'INPUT') {
    const dm = document.getElementById('delete-modal');
    if (dm.classList.contains('active')) { document.getElementById('modal-confirm').click(); return; }
    const pm = document.getElementById('park-modal');
    if (pm.classList.contains('active')) { document.getElementById('park-modal-confirm').click(); return; }
    const sm = document.getElementById('sticky-delete-modal');
    if (sm.classList.contains('active')) { document.getElementById('sticky-delete-confirm').click(); return; }
    const rm = document.getElementById('reassign-modal');
    if (rm.classList.contains('active')) { document.getElementById('reassign-confirm').click(); return; }
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (focusedStickyId && document.activeElement.tagName !== 'TEXTAREA' && document.activeElement.tagName !== 'INPUT') {
      confirmDeleteSticky(focusedStickyId);
    }
  }
});

function focusSticky(id) {
  focusedStickyId = id;
  document.querySelectorAll('.sticky.focused').forEach(el => el.classList.remove('focused'));
  const el = document.querySelector('.sticky[data-id="' + id + '"]');
  if (el) el.classList.add('focused');
}

function changeStickyColor(id, color) {
  const s = stickies.find(s => s.id === id);
  if (s) { s.color = color; renderStickies(); saveStickies(); }
}

let justFinishedAction = false;
let lastBoardHeight = 0;
function onBoardClick(e) {
  if (e.target.id !== 'sticky-board') return;
  if (justFinishedAction) { justFinishedAction = false; return; }
  // Skip if board was just resized (height changed)
  const board = document.getElementById('sticky-board');
  if (lastBoardHeight && Math.abs(board.offsetHeight - lastBoardHeight) > 5) {
    lastBoardHeight = board.offsetHeight;
    return;
  }
  lastBoardHeight = board.offsetHeight;
  const rect = board.getBoundingClientRect();
  const x = Math.max(0, Math.min(e.clientX - rect.left - 80, rect.width - 170));
  const y = Math.max(0, Math.min(e.clientY - rect.top - 30, rect.height - 70));
  const id = Date.now().toString();
  stickies.push({ id, text: '', x, y, w: 160, h: 70, color: '#859900' });
  renderStickies();
  saveStickies();
  // Focus the new sticky
  setTimeout(() => {
    const ta = document.querySelector('.sticky[data-id="' + id + '"] textarea');
    if (ta) ta.focus();
  }, 50);
}

function renderStickies() {
  const board = document.getElementById('sticky-board');
  board.innerHTML = stickies.map(s =>
    '<div class="sticky" data-id="' + s.id + '" style="left:' + s.x + 'px;top:' + s.y + 'px;width:' + (s.w || 160) + 'px;height:' + (s.h || 70) + 'px;background:' + s.color + '" '
    + 'onmousedown="startDrag(event, \\'' + s.id + '\\')" onclick="focusSticky(\\'' + s.id + '\\')">'
    + '<div class="sticky-colors">'
    + '<div class="sticky-color-btn" style="background:#859900" onclick="changeStickyColor(\\'' + s.id + '\\', \\'#859900\\')"></div>'
    + '<div class="sticky-color-btn" style="background:#6c71c4" onclick="changeStickyColor(\\'' + s.id + '\\', \\'#6c71c4\\')"></div>'
    + '<div class="sticky-color-btn" style="background:#268bd2" onclick="changeStickyColor(\\'' + s.id + '\\', \\'#268bd2\\')"></div>'
    + '<div class="sticky-color-btn" style="background:#2aa198" onclick="changeStickyColor(\\'' + s.id + '\\', \\'#2aa198\\')"></div>'
    + '<div class="sticky-color-btn" style="background:#cb4b16" onclick="changeStickyColor(\\'' + s.id + '\\', \\'#cb4b16\\')"></div>'
    + '<div class="sticky-color-btn" style="background:#d33682" onclick="changeStickyColor(\\'' + s.id + '\\', \\'#d33682\\')"></div>'
    + '</div>'
    + '<button class="sticky-delete" onclick="confirmDeleteSticky(\\'' + s.id + '\\')" title="Delete">&times;</button>'
    + '<textarea class="sticky-text" onmousedown="event.stopPropagation()" '
    + 'onblur="updateStickyText(\\'' + s.id + '\\', this.value)" '
    + 'onkeydown="if(event.key===\\'Escape\\'){this.blur();event.stopPropagation()}">' + escapeHtml(s.text) + '</textarea>'
    + '<div class="sticky-resize" onmousedown="startResize(event, \\'' + s.id + '\\')"></div>'
    + '</div>'
  ).join('');
}

function startDrag(e, id) {
  if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'BUTTON') return;
  // Blur any active textarea to stop editing
  if (document.activeElement.tagName === 'TEXTAREA') document.activeElement.blur();
  dragTarget = id;
  const el = document.querySelector('.sticky[data-id="' + id + '"]');
  const rect = el.getBoundingClientRect();
  dragOffset.x = e.clientX - rect.left;
  dragOffset.y = e.clientY - rect.top;
  e.preventDefault();
}

function startResize(e, id) {
  resizeTarget = id;
  e.preventDefault();
  e.stopPropagation();
}

document.addEventListener('mousemove', function(e) {
  if (resizeTarget) {
    const el = document.querySelector('.sticky[data-id="' + resizeTarget + '"]');
    const s = stickies.find(s => s.id === resizeTarget);
    if (!el || !s) return;
    const rect = el.getBoundingClientRect();
    s.w = Math.max(100, e.clientX - rect.left);
    s.h = Math.max(50, e.clientY - rect.top);
    el.style.width = s.w + 'px';
    el.style.height = s.h + 'px';
    return;
  }
  if (!dragTarget) return;
  const board = document.getElementById('sticky-board');
  const rect = board.getBoundingClientRect();
  const s = stickies.find(s => s.id === dragTarget);
  if (!s) return;
  s.x = Math.max(0, Math.min(e.clientX - rect.left - dragOffset.x, rect.width - (s.w || 160)));
  s.y = Math.max(0, Math.min(e.clientY - rect.top - dragOffset.y, rect.height - (s.h || 70)));
  const el = document.querySelector('.sticky[data-id="' + dragTarget + '"]');
  if (el) { el.style.left = s.x + 'px'; el.style.top = s.y + 'px'; }
});

document.addEventListener('mouseup', function() {
  if (dragTarget) { saveStickies(); dragTarget = null; justFinishedAction = true; }
  if (resizeTarget) { saveStickies(); resizeTarget = null; justFinishedAction = true; }
});

function updateStickyText(id, text) {
  const s = stickies.find(s => s.id === id);
  if (s) { s.text = text; saveStickies(); }
}

const stickyUndoStack = [];

function deleteSticky(id) {
  const deleted = stickies.find(s => s.id === id);
  if (deleted) {
    stickyUndoStack.push({ ...deleted });
    if (stickyUndoStack.length > 10) stickyUndoStack.shift();
  }
  stickies = stickies.filter(s => s.id !== id);
  if (focusedStickyId === id) focusedStickyId = null;
  renderStickies();
  saveStickies();
}

function undoDeleteSticky() {
  if (!stickyUndoStack.length) return;
  const restored = stickyUndoStack.pop();
  stickies.push(restored);
  renderStickies();
  saveStickies();
  focusSticky(restored.id);
}

function confirmDeleteSticky(id) {
  const s = stickies.find(s => s.id === id);
  if (!s || !s.text.trim()) {
    deleteSticky(id);
    return;
  }
  const modal = document.getElementById('sticky-delete-modal');
  document.getElementById('sticky-delete-confirm').onclick = function() {
    deleteSticky(id);
    closeStickyDeleteModal();
  };
  modal.classList.add('active');
}

function closeStickyDeleteModal() {
  document.getElementById('sticky-delete-modal').classList.remove('active');
}

async function saveStickies() {
  await fetch(API + '/api/stickies', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(stickies)
  });
}

async function loadStickies() {
  try {
    const res = await fetch(API + '/api/stickies');
    stickies = await res.json();
    renderStickies();
  } catch {}
}

// ─── PR Assignees ────────────────────────────────────────────────
async function addGhRepo() {
  const input = document.getElementById('gh-repo-input');
  const repo = input.value.trim();
  if (!repo || !repo.includes('/')) return;
  await fetch(API + '/api/github-repos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo })
  });
  input.value = '';
  await loadGhRepos();
  await refreshPRs();
}

async function removeGhRepo(repo) {
  await fetch(API + '/api/github-repos/' + encodeURIComponent(repo), { method: 'DELETE' });
  await loadGhRepos();
  await refreshPRs();
}

async function loadGhRepos() {
  try {
    const res = await fetch(API + '/api/github-repos');
    const repos = await res.json();
    document.getElementById('gh-repos-list').innerHTML = repos.map(r =>
      '<span style="background:var(--bg-alt);padding:2px 6px;border-radius:3px;margin-right:4px">'
      + escapeHtml(r)
      + ' <span style="cursor:pointer;color:var(--red)" onclick="removeGhRepo(\\'' + escapeAttr(r) + '\\')">&times;</span>'
      + '</span>'
    ).join('');
  } catch {}
}

async function addGhUser() {
  const input = document.getElementById('gh-user-input');
  const username = input.value.trim();
  if (!username) return;
  await fetch(API + '/api/github-users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username })
  });
  input.value = '';
  await refreshPRs();
}

async function removeGhUser(username) {
  await fetch(API + '/api/github-users/' + encodeURIComponent(username), { method: 'DELETE' });
  await refreshPRs();
}

async function refreshPRs() {
  const btn = document.getElementById('pr-refresh-btn');
  const status = document.getElementById('pr-status');
  btn.disabled = true;
  btn.textContent = 'Loading...';
  status.textContent = '';

  try {
    const [usersRes, prsRes] = await Promise.all([
      fetch(API + '/api/github-users'),
      fetch(API + '/api/github-prs')
    ]);
    const users = await usersRes.json();
    const prs = await prsRes.json();
    renderPRs(users, prs);
    const total = Object.values(prs).reduce((sum, arr) => sum + arr.length, 0);
    const now = new Date().toLocaleString('sv-SE', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' }).replace(',', '');
    status.textContent = total + ' PR(s) across ' + users.length + ' user(s) \u00b7 Refreshed ' + now;
  } catch (e) {
    status.textContent = 'Error: ' + e.message;
  }

  btn.textContent = 'Refresh PRs';
  btn.disabled = false;
}

function renderPRs(users, prs) {
  const container = document.getElementById('pr-sections');
  if (users.length === 0) {
    container.innerHTML = '<p class="empty-state">Add GitHub usernames to track their PR review assignments.</p>';
    return;
  }

  // Sort users by PR count descending
  const sortedUsers = [...users].sort((a, b) => (prs[b] || []).length - (prs[a] || []).length);

  container.innerHTML = sortedUsers.map(user => {
    const userPrs = prs[user] || [];
    const otherUsers = users.filter(u => u !== user);
    const rows = userPrs.length === 0
      ? '<tr><td colspan="7" class="empty-state">No PRs assigned</td></tr>'
      : userPrs.map(pr => {
        const age = Math.floor((Date.now() - new Date(pr.createdAt).getTime()) / 86400000);
        const ageColor = age > 7 ? 'var(--red)' : age > 3 ? 'var(--orange)' : 'var(--fg)';
        const reassignBtns = otherUsers.map(other =>
          '<button class="btn btn-focus" style="font-size:10px;padding:2px 8px;margin:1px" onclick="reassignPR(' + pr.number + ', \\'' + escapeAttr(user) + '\\', \\'' + escapeAttr(other) + '\\', \\'' + escapeAttr(pr.repo || '') + '\\')">' + escapeHtml(other) + '</button>'
        ).join(' ');
        return '<tr>'
          + '<td><a href="' + escapeHtml(pr.url) + '" target="_blank" style="color:var(--blue);text-decoration:none">#' + pr.number + '</a></td>'
          + '<td>' + escapeHtml(pr.title) + (pr.repo && pr.repo !== 'fleetdm/fleet' ? ' <span style="color:var(--violet);font-size:10px">[' + escapeHtml(pr.repo.split('/')[1]) + ']</span>' : '') + '</td>'
          + '<td>' + escapeHtml(pr.author.login) + '</td>'
          + '<td style="font-size:11px">' + (function() {
            var s = pr.reviewStatus;
            var base = s === 'approved' ? '<span style="color:var(--green);font-weight:600">&#10003; approved</span>'
              : s === 'commented' ? '<span style="color:var(--cyan);font-weight:600">&#9998; commented</span>'
              : '<span style="color:var(--fg-muted);font-weight:600">&#9679; pending</span>';
            var rp = pr.reviewProgress;
            if (rp && rp.filesViewed > 0) {
              var pct = Math.round(rp.linesViewed / (rp.linesTotal || 1) * 100);
              base += '<br><span style="color:var(--violet);font-size:10px">' + rp.filesViewed + '/' + rp.filesTotal + ' files (' + pct + '% lines)</span>';
            }
            return base;
          })() + '</td>'
          + '<td style="font-size:11px"><span style="font-weight:600">' + pr.totalLines + '</span> <span style="color:var(--fg-muted)">(' + pr.prodLines + ' prod, ' + pr.testLines + ' test)</span></td>'
          + '<td style="color:' + ageColor + '">' + age + 'd ago</td>'
          + '<td class="actions">' + reassignBtns + '</td>'
          + '</tr>';
      }).join('');

    // Community drafts for this user
    const communityDrafts = prs[user + ':community'] || [];
    let communitySection = '';
    if (communityDrafts.length > 0) {
      const cRows = communityDrafts.map(pr => {
        const age = Math.floor((Date.now() - new Date(pr.createdAt).getTime()) / 86400000);
        const ageColor = age > 14 ? 'var(--red)' : age > 7 ? 'var(--orange)' : 'var(--fg)';
        return '<tr>'
          + '<td><a href="' + escapeHtml(pr.url) + '" target="_blank" style="color:var(--blue);text-decoration:none">#' + pr.number + '</a></td>'
          + '<td>' + escapeHtml(pr.title) + (pr.repo && pr.repo !== 'fleetdm/fleet' ? ' <span style="color:var(--violet);font-size:10px">[' + escapeHtml(pr.repo.split('/')[1]) + ']</span>' : '') + '</td>'
          + '<td style="color:var(--orange)">' + escapeHtml(pr.author) + '</td>'
          + '<td style="color:' + ageColor + '">' + age + 'd in draft</td>'
          + '</tr>';
      }).join('');
      communitySection = '<div style="margin-top:12px;padding-top:8px;border-top:1px dashed var(--bg-border);margin-left:24px;padding-left:12px;border-left:3px solid var(--orange)">'
        + '<div style="font-size:12px;font-weight:600;color:var(--orange);margin-bottom:6px">&#127760; ' + escapeHtml(user) + ' - Community PRs in draft (' + communityDrafts.length + ')</div>'
        + '<table><thead><tr><th style="width:80px">PR</th><th>Title</th><th style="width:120px">Author</th><th style="width:100px">Age</th></tr></thead>'
        + '<tbody>' + cRows + '</tbody></table></div>';
    }

    return '<div style="margin-bottom:24px">'
      + '<h2 style="color:var(--blue);border-left:3px solid var(--blue);padding-left:8px;display:flex;align-items:center;gap:8px">'
      + '<a href="https://github.com/fleetdm/fleet/pulls/assigned/' + escapeHtml(user) + '" target="_blank" style="color:var(--blue);text-decoration:none">' + escapeHtml(user) + '</a>'
      + ' <span class="count">(' + userPrs.length + ')</span>'
      + ' <button class="btn btn-delete" style="font-size:10px;padding:2px 6px" onclick="removeGhUser(\\'' + escapeAttr(user) + '\\')">x</button>'
      + '</h2>'
      + '<table><thead><tr><th style="width:80px">PR</th><th>Title</th><th style="width:120px">Author</th><th style="width:80px">Status</th><th style="width:120px">Lines</th><th style="width:80px">Age</th><th>Reassign</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table>'
      + communitySection
      + '</div>';
  }).join('');
}

function reassignPR(prNumber, fromUser, toUser, repo) {
  const modal = document.getElementById('reassign-modal');
  document.getElementById('reassign-pr').textContent = '#' + prNumber;
  document.getElementById('reassign-to').textContent = toUser;
  document.getElementById('reassign-confirm').onclick = async function() {
    closeReassignModal();
    const res = await fetch(API + '/api/github-reassign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prNumber, fromUser, toUser, repo })
    });
    const data = await res.json();
    if (data.ok) {
      await refreshPRs();
    }
  };
  modal.classList.add('active');
}

function closeReassignModal() {
  document.getElementById('reassign-modal').classList.remove('active');
}

// ─── PX Teams ────────────────────────────────────────────────────
async function addPxTeam() {
  const input = document.getElementById('px-team-input');
  const team = input.value.trim();
  if (!team) return;
  await fetch(API + '/api/px-teams', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ team })
  });
  input.value = '';
  await refreshPX();
}

async function removePxTeam(team) {
  await fetch(API + '/api/px-teams/' + encodeURIComponent(team), { method: 'DELETE' });
  await refreshPX();
}

async function refreshPX() {
  const btn = document.getElementById('px-refresh-btn');
  const status = document.getElementById('px-status');
  btn.disabled = true;
  btn.textContent = 'Loading...';
  status.textContent = '';

  try {
    const [teamsRes, issuesRes] = await Promise.all([
      fetch(API + '/api/px-teams'),
      fetch(API + '/api/px-issues')
    ]);
    const teams = await teamsRes.json();
    const issues = await issuesRes.json();
    renderPX(teams, issues);
    const total = Object.values(issues).reduce((sum, arr) => sum + arr.length, 0);
    const now = new Date().toLocaleString('sv-SE', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' }).replace(',', '');
    status.textContent = total + ' issue(s) across ' + teams.length + ' team(s) \u00b7 Refreshed ' + now;
  } catch (e) {
    status.textContent = 'Error: ' + e.message;
  }

  btn.textContent = 'Refresh';
  btn.disabled = false;
}

function renderPX(teams, issues) {
  const container = document.getElementById('px-sections');
  if (teams.length === 0) {
    container.innerHTML = '<p class="empty-state">Add team labels to track their P0/P1/P2 issues.</p>';
    return;
  }

  // Sort teams by issue count descending
  const sortedTeams = [...teams].sort((a, b) => (issues[b] || []).length - (issues[a] || []).length);

  const priorityColor = { P0: 'var(--red)', P1: 'var(--orange)', P2: 'var(--yellow)' };

  container.innerHTML = sortedTeams.map(team => {
    const teamIssues = issues[team] || [];
    const rows = teamIssues.length === 0
      ? '<tr><td colspan="5" class="empty-state">No P0/P1/P2 issues</td></tr>'
      : teamIssues.map(issue => {
        const age = Math.floor((Date.now() - new Date(issue.createdAt).getTime()) / 86400000);
        const ageColor = age > 30 ? 'var(--red)' : age > 14 ? 'var(--orange)' : 'var(--fg)';
        const assignees = (issue.assignees || []).map(a => a.login).join(', ') || 'unassigned';
        return '<tr>'
          + '<td><span style="color:' + (priorityColor[issue.priority] || 'var(--fg)') + ';font-weight:700">' + issue.priority + '</span></td>'
          + '<td><a href="' + escapeHtml(issue.url) + '" target="_blank" style="color:var(--blue);text-decoration:none">#' + issue.number + '</a></td>'
          + '<td>' + escapeHtml(issue.title) + '</td>'
          + '<td>' + escapeHtml(assignees) + '</td>'
          + '<td style="color:' + ageColor + '">' + age + 'd</td>'
          + '</tr>';
      }).join('');

    // Count by priority
    const p0 = teamIssues.filter(i => i.priority === 'P0').length;
    const p1 = teamIssues.filter(i => i.priority === 'P1').length;
    const p2 = teamIssues.filter(i => i.priority === 'P2').length;
    const summary = (p0 ? '<span style="color:var(--red)">' + p0 + ' P0</span> ' : '')
      + (p1 ? '<span style="color:var(--orange)">' + p1 + ' P1</span> ' : '')
      + (p2 ? '<span style="color:var(--yellow)">' + p2 + ' P2</span>' : '');

    return '<div style="margin-bottom:24px">'
      + '<h2 style="color:var(--blue);border-left:3px solid var(--blue);padding-left:8px;display:flex;align-items:center;gap:8px">'
      + '<a href="https://github.com/fleetdm/fleet/issues?q=is%3Aopen+label%3A' + encodeURIComponent(team) + '+label%3AP0%2CP1%2CP2" target="_blank" style="color:var(--blue);text-decoration:none">' + escapeHtml(team) + '</a>'
      + ' <span class="count">(' + teamIssues.length + ')</span>'
      + ' <span style="font-size:12px;font-weight:400">' + summary + '</span>'
      + ' <button class="btn btn-delete" style="font-size:10px;padding:2px 6px" onclick="removePxTeam(\\'' + escapeAttr(team) + '\\')">x</button>'
      + '</h2>'
      + '<table><thead><tr><th style="width:50px">P</th><th style="width:80px">#</th><th>Title</th><th style="width:150px">Assignee</th><th style="width:60px">Age</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table>'
      + '</div>';
  }).join('');
}

// ─── Releases ────────────────────────────────────────────────────
let sprintCount = parseInt(localStorage.getItem('tt-sprint-count') || '5');
document.getElementById('sprint-count-display').textContent = sprintCount;

function changeSprintCount(delta) {
  sprintCount = Math.max(3, Math.min(10, sprintCount + delta));
  localStorage.setItem('tt-sprint-count', sprintCount);
  document.getElementById('sprint-count-display').textContent = sprintCount;
  refreshReleases();
}

function bumpMinor(version, n) {
  const parts = version.split('.');
  parts[1] = String(parseInt(parts[1]) + n);
  return parts.join('.');
}

async function loadReleaseAnchor() {
  try {
    const res = await fetch(API + '/api/release-anchor');
    const anchor = await res.json();
    if (anchor) {
      document.getElementById('rel-anchor-date').value = anchor.date;
      document.getElementById('rel-anchor-server').value = anchor.serverVersion;
      document.getElementById('rel-anchor-fleetd').value = anchor.fleetdVersion;
    }
  } catch {}
  refreshReleases();
}

async function setReleaseAnchor() {
  const date = document.getElementById('rel-anchor-date').value;
  const serverVersion = document.getElementById('rel-anchor-server').value.trim();
  const fleetdVersion = document.getElementById('rel-anchor-fleetd').value.trim();
  if (!date || !serverVersion || !fleetdVersion) return;
  await fetch(API + '/api/release-anchor', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date, serverVersion, fleetdVersion })
  });
  refreshReleases();
}

function refreshReleases() {
  const anchorDate = document.getElementById('rel-anchor-date').value;
  const serverVersion = document.getElementById('rel-anchor-server').value.trim();
  const fleetdVersion = document.getElementById('rel-anchor-fleetd').value.trim();
  const st = document.getElementById('rel-status');

  if (!anchorDate || !serverVersion || !fleetdVersion) {
    document.getElementById('rel-gantt').innerHTML = '<p class="empty-state">Set an anchor to view the release schedule.</p>';
    st.textContent = '';
    return;
  }

  const SPRINT_DAYS = 21;
  const anchor = new Date(anchorDate + 'T12:00:00');
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  const daysSinceAnchor = Math.floor((new Date(todayStr + 'T12:00:00') - anchor) / 86400000);
  const currentSprintIndex = Math.max(0, Math.floor(daysSinceAnchor / SPRINT_DAYS));

  const startIndex = Math.max(0, currentSprintIndex - 1);
  const sprints = [];
  for (let i = startIndex; i < startIndex + sprintCount; i++) {
    const sprintStart = new Date(anchor);
    sprintStart.setDate(sprintStart.getDate() + (i * SPRINT_DAYS));
    const sprintEnd = new Date(sprintStart);
    sprintEnd.setDate(sprintEnd.getDate() + SPRINT_DAYS - 1);

    const rcDate = new Date(sprintStart);
    rcDate.setDate(rcDate.getDate() + 7);
    const relDate = new Date(sprintStart);
    relDate.setDate(relDate.getDate() + 14);

    sprints.push({
      start: sprintStart.toISOString().slice(0, 10),
      end: sprintEnd.toISOString().slice(0, 10),
      label: i === currentSprintIndex ? 'current' : i < currentSprintIndex ? 'previous' : '',
      serverVersion: bumpMinor(serverVersion, i),
      fleetdVersion: bumpMinor(fleetdVersion, i),
      rcServerVersion: i > 0 ? bumpMinor(serverVersion, i - 1) : null,
      rcFleetdVersion: i > 0 ? bumpMinor(fleetdVersion, i - 1) : null,
      rcDateStr: rcDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      relDateStr: relDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    });
  }

  renderGantt(sprints);
  const now = new Date().toLocaleString('sv-SE', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' }).replace(',', '');
  st.textContent = sprints.length + ' sprints \u00b7 Refreshed ' + now;
}

function renderGantt(sprints) {
  const container = document.getElementById('rel-gantt');
  if (!sprints || sprints.length === 0) {
    container.innerHTML = '<p class="empty-state">No releases to show.</p>';
    return;
  }

  container.innerHTML = '<div class="gantt">' + sprints.map(s => {
    const isCurrent = s.label === 'current';
    const isPrevious = s.label === 'previous';
    const startStr = new Date(s.start + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const endStr = new Date(s.end + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

    const serverItem = '<div class="gantt-item gantt-item-server">' + escapeHtml(s.serverVersion) + '</div>';
    const fleetdItem = '<div class="gantt-item gantt-item-fleetd">' + escapeHtml(s.fleetdVersion) + '</div>';

    let rcArrow = '';
    let releaseArrow = '';
    if (s.rcServerVersion) {
      const rcNames = s.rcServerVersion + ' + ' + s.rcFleetdVersion;
      rcArrow = '<div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--bg-border);margin-right:66%;text-align:center">'
        + '<div style="color:var(--violet);font-size:16px">&#9650;</div>'
        + '<div style="font-size:10px;color:var(--violet);font-weight:600;white-space:nowrap">Cut RC ' + s.rcDateStr + '</div>'
        + '<div style="font-size:10px;color:var(--fg-muted)">' + escapeHtml(rcNames) + '</div>'
        + '</div>';
      releaseArrow = '<div style="margin-top:4px;margin-left:66%;text-align:center">'
        + '<div style="color:var(--orange);font-size:16px">&#9650;</div>'
        + '<div style="font-size:10px;color:var(--orange);font-weight:600;white-space:nowrap">Release ' + s.relDateStr + '</div>'
        + '<div style="font-size:10px;color:var(--fg-muted)">' + escapeHtml(rcNames) + '</div>'
        + '</div>';
    }

    return '<div class="gantt-sprint' + (isCurrent ? ' current' : '') + '"' + (isPrevious ? ' style="opacity:0.6"' : '') + '>'
      + '<div class="gantt-header">'
      + (isPrevious ? '<span style="color:var(--fg-muted)">Previous</span><br>' : isCurrent ? '<span style="color:var(--orange)">Current</span><br>' : '')
      + '<span style="color:var(--fg-muted)">' + startStr + ' - ' + endStr + '</span>'
      + '</div>'
      + '<div class="gantt-body">'
      + serverItem
      + fleetdItem
      + rcArrow
      + releaseArrow
      + '</div></div>';
  }).join('') + '</div>';
}

loadReleaseAnchor();

// ─── Alerts ──────────────────────────────────────────────────────
async function startAlerts() {
  const cadence = parseInt(document.getElementById('alert-cadence').value) || 60;
  await fetch(API + '/api/alerts/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cadence })
  });
  updateAlertUI();
}

async function stopAlerts() {
  await fetch(API + '/api/alerts/stop', { method: 'POST' });
  updateAlertUI();
}

async function runAlertNow() {
  const btn = document.getElementById('alert-run-btn');
  btn.disabled = true;
  btn.textContent = 'Running...';
  const res = await fetch(API + '/api/alerts/run', { method: 'POST' });
  const data = await res.json();
  if (!data.ok) {
    document.getElementById('alert-status').textContent = data.error || 'Error';
  }
  btn.textContent = 'Run Now';
  btn.disabled = false;
  await updateAlertUI();
}

async function clearAlerts() {
  await fetch(API + '/api/alerts/clear', { method: 'POST' });
  await updateAlertUI();
}

function copyAlertTable(tableId) {
  const table = document.getElementById(tableId);
  if (!table) return;
  const rows = table.querySelectorAll('tr');
  const lines = [];
  for (const row of rows) {
    const cells = row.querySelectorAll('th, td');
    lines.push(Array.from(cells).map(c => c.textContent.trim()).join('\\t'));
  }
  navigator.clipboard.writeText(lines.join('\\n')).then(() => {
    const btn = table.parentElement.querySelector('button');
    if (btn) { btn.textContent = 'Copied!'; setTimeout(() => btn.textContent = 'Copy', 1500); }
  });
}

function initColGrips() {
  document.querySelectorAll('.col-grip').forEach(grip => {
    grip.addEventListener('mousedown', e => {
      e.preventDefault();
      const th = grip.parentElement;
      const startX = e.clientX;
      const startW = th.offsetWidth;
      grip.classList.add('dragging');
      function onMove(ev) { th.style.width = Math.max(40, startW + ev.clientX - startX) + 'px'; }
      function onUp() { grip.classList.remove('dragging'); document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); }
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  });
}

async function updateAlertUI() {
  try {
    const res = await fetch(API + '/api/alerts/status');
    const data = await res.json();

    const startBtn = document.getElementById('alert-start-btn');
    const stopBtn = document.getElementById('alert-stop-btn');
    const runBtn = document.getElementById('alert-run-btn');
    const statusEl = document.getElementById('alert-status');

    startBtn.disabled = data.active;
    stopBtn.disabled = !data.active;
    runBtn.disabled = data.running;
    document.getElementById('alert-cadence').value = data.cadence;

    if (data.active) {
      statusEl.innerHTML = '<span style="color:var(--green);font-weight:600">&#9679; Active</span>' + (data.running ? ' <span style="color:var(--orange)">(running...)</span>' : '');
    } else {
      statusEl.innerHTML = '<span style="color:var(--fg-muted)">&#9679; Stopped</span>';
    }

    // Render log
    const logEl = document.getElementById('alert-log');
    if (data.log.length === 0) {
      logEl.innerHTML = '<p class="empty-state">No alerts yet. Set cadence and press Start.</p>';
    } else {
      logEl.innerHTML = data.log.slice().reverse().map((entry, i) => {
        const color = entry.count === 0 ? 'var(--green)' : entry.count > 0 ? 'var(--orange)' : 'var(--red)';
        let body = '';
        if (entry.details && entry.details.length > 0) {
          const eid = 'alert-entry-' + i;
          const isBug = entry.check === 'unreleased-bug';
          body = '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">'
            + '<span style="font-weight:600;color:' + color + '">' + escapeHtml(entry.message) + '</span>'
            + '<button class="refresh-btn" style="font-size:10px;padding:1px 6px" onclick="copyAlertTable(\\'' + eid + '\\')" title="Copy table to clipboard">Copy</button>'
            + '</div>';
          body += '<table id="' + eid + '" style="width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed">';
          const thStyle = 'padding:4px 8px;color:var(--fg-muted);position:relative;overflow:hidden;text-overflow:ellipsis';
          const grip = '<div class="col-grip"></div>';
          body += '<tr style="border-bottom:2px solid var(--bg-border);text-align:left">'
            + '<th style="' + thStyle + ';width:70px">Ticket' + grip + '</th>'
            + '<th style="' + thStyle + '">Title' + grip + '</th>'
            + '<th style="' + thStyle + ';width:120px">Column' + grip + '</th>'
            + '<th style="' + thStyle + ';width:130px">Team' + grip + '</th>'
            + '<th style="' + thStyle + ';width:140px">Owner' + grip + '</th>'
            + (isBug ? '<th style="' + thStyle + ';width:140px">PR Assignees</th>' : '')
            + '</tr>';
          for (const board of entry.details) {
            for (const item of board.items) {
              const owner = (item.assignees || []).join(', ') || '<span style="color:var(--red)">unassigned</span>';
              const reviewers = item.reviewers || '';
              const revHtml = !reviewers ? '' : reviewers.includes('no ') ? '<span style="color:var(--red)">' + escapeHtml(reviewers) + '</span>' : escapeHtml(reviewers);
              body += '<tr style="border-bottom:1px solid var(--bg-border)">'
                + '<td style="padding:4px 8px"><a href="' + escapeAttr(item.url) + '" target="_blank" style="color:var(--blue)">#' + item.number + '</a></td>'
                + '<td style="padding:4px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:0" title="' + escapeAttr(item.title || '') + '">' + escapeHtml(item.title || '') + '</td>'
                + '<td style="padding:4px 8px">' + escapeHtml(item.status) + '</td>'
                + '<td style="padding:4px 8px">' + escapeHtml(board.board) + '</td>'
                + '<td style="padding:4px 8px">' + owner + '</td>'
                + (isBug ? '<td style="padding:4px 8px">' + revHtml + '</td>' : '')
                + '</tr>';
            }
          }
          body += '</table>';
        } else if (entry.count === 0) {
          body = '<span style="font-weight:600;color:' + color + '">' + escapeHtml(entry.message) + '</span>';
        } else {
          body = '<span style="font-weight:600;color:var(--red)">' + escapeHtml(entry.message) + '</span>';
        }
        return '<div style="padding:8px 0;border-bottom:1px solid var(--bg-border)">'
          + '<span style="color:var(--fg-muted);font-size:11px">' + escapeHtml(entry.time) + '</span>'
          + '<div style="margin-top:4px">' + body + '</div>'
          + '</div>';
      }).join('');
    }

    initColGrips();
  } catch {}
}


// Poll alert status every 10 seconds
setInterval(updateAlertUI, 10000);
updateAlertUI();

// ─── Confidential ────────────────────────────────────────────────
let confKey = null; // CryptoKey, only in memory
let confSaveTimer = null;

async function deriveKey(password, salt) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptText(text, password) {
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text));
  // Pack: salt(16) + iv(12) + ciphertext
  const buf = new Uint8Array(salt.length + iv.length + new Uint8Array(ciphertext).length);
  buf.set(salt, 0);
  buf.set(iv, 16);
  buf.set(new Uint8Array(ciphertext), 28);
  return btoa(String.fromCharCode(...buf));
}

async function decryptText(b64, password) {
  const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const salt = raw.slice(0, 16);
  const iv = raw.slice(16, 28);
  const ciphertext = raw.slice(28);
  const key = await deriveKey(password, salt);
  const dec = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return new TextDecoder().decode(dec);
}

async function unlockConfidential() {
  const pw = document.getElementById('conf-password').value;
  if (!pw) return;
  document.getElementById('conf-error').textContent = '';

  try {
    const res = await fetch(API + '/api/confidential');
    const data = await res.json();

    if (data.encrypted) {
      try {
        const raw = await decryptText(data.encrypted, pw);
        confKey = pw;
        // Parse: could be plain text (legacy) or JSON {text, table}
        try {
          const parsed = JSON.parse(raw);
          document.getElementById('conf-textarea').value = parsed.text || '';
          confTableData = parsed.table || [['',''],['','']];
        } catch {
          document.getElementById('conf-textarea').value = raw;
          confTableData = [['',''],['','']];
        }
        renderConfTable();
        showConfUnlocked();
      } catch {
        document.getElementById('conf-error').textContent = 'Wrong password.';
      }
    } else {
      confKey = pw;
      document.getElementById('conf-textarea').value = '';
      confTableData = [['','',''],['','',''],['','','']];
      renderConfTable();
      showConfUnlocked();
    }
  } catch (e) {
    document.getElementById('conf-error').textContent = 'Error: ' + e.message;
  }
}

function showConfUnlocked() {
  document.getElementById('conf-locked').style.display = 'none';
  document.getElementById('conf-unlocked').style.display = '';
  document.getElementById('conf-password').value = '';
}

function lockConfidential() {
  confKey = null;
  confTableData = [];
  document.getElementById('conf-locked').style.display = '';
  document.getElementById('conf-unlocked').style.display = 'none';
  document.getElementById('conf-textarea').value = '';
  document.getElementById('conf-table').innerHTML = '';
  document.getElementById('conf-error').textContent = '';
}

async function saveConfidential() {
  if (!confKey) return;
  // Debounce: save 1 second after last keystroke
  clearTimeout(confSaveTimer);
  confSaveTimer = setTimeout(async () => {
    const text = document.getElementById('conf-textarea').value;
    readConfTableData();
    const payload = JSON.stringify({ text, table: confTableData });
    const encrypted = await encryptText(payload, confKey);
    await fetch(API + '/api/confidential', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ encrypted })
    });
  }, 1000);
}

// ─── Confidential Table ──────────────────────────────────────────
let confTableData = [];

function renderConfTable() {
  const table = document.getElementById('conf-table');
  if (!confTableData.length) { table.innerHTML = ''; return; }
  const cols = confTableData[0].length;
  table.innerHTML = confTableData.map((row, ri) =>
    '<tr>' + row.map((cell, ci) =>
      '<td contenteditable="true" style="border:1px solid var(--bg-border);padding:4px 8px;min-width:80px;font-size:12px;color:var(--fg)'
      + (ri === 0 ? ';font-weight:600;background:var(--bg)' : '')
      + '" oninput="saveConfidential()">'
      + escapeHtml(cell) + '</td>'
    ).join('') + '</tr>'
  ).join('');
}

function readConfTableData() {
  const table = document.getElementById('conf-table');
  const rows = table.querySelectorAll('tr');
  confTableData = Array.from(rows).map(tr =>
    Array.from(tr.querySelectorAll('td')).map(td => td.textContent)
  );
}

function addConfRow() {
  readConfTableData();
  const cols = confTableData.length ? confTableData[0].length : 3;
  confTableData.push(new Array(cols).fill(''));
  renderConfTable();
  saveConfidential();
}

function addConfCol() {
  readConfTableData();
  confTableData.forEach(row => row.push(''));
  renderConfTable();
  saveConfidential();
}

function removeConfRow() {
  readConfTableData();
  if (confTableData.length > 1) {
    confTableData.pop();
    renderConfTable();
    saveConfidential();
  }
}

function removeConfCol() {
  readConfTableData();
  if (confTableData.length && confTableData[0].length > 1) {
    confTableData.forEach(row => row.pop());
    renderConfTable();
    saveConfidential();
  }
}

function showChangePassword() {
  document.getElementById('conf-change-pw').style.display = '';
  document.getElementById('conf-new-pw').value = '';
  document.getElementById('conf-new-pw2').value = '';
  document.getElementById('conf-pw-error').textContent = '';
  document.getElementById('conf-new-pw').focus();
}

function hideChangePassword() {
  document.getElementById('conf-change-pw').style.display = 'none';
}

async function changeConfPassword() {
  const newPw = document.getElementById('conf-new-pw').value;
  const newPw2 = document.getElementById('conf-new-pw2').value;
  const errEl = document.getElementById('conf-pw-error');

  if (!newPw) { errEl.textContent = 'Enter new password'; return; }
  if (newPw !== newPw2) { errEl.textContent = 'Passwords do not match'; return; }
  if (newPw === confKey) { errEl.textContent = 'Same as current password'; return; }

  // Re-encrypt with new password
  const text = document.getElementById('conf-textarea').value;
  readConfTableData();
  const payload = JSON.stringify({ text, table: confTableData });
  const encrypted = await encryptText(payload, newPw);
  await fetch(API + '/api/confidential', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ encrypted })
  });

  confKey = newPw;
  hideChangePassword();
  errEl.textContent = '';
  // Brief confirmation
  const span = document.querySelector('#conf-unlocked > div > span');
  span.textContent = '\\u2705 Password changed!';
  setTimeout(() => { span.innerHTML = '&#128275; Unlocked'; }, 2000);
}

// Auto-lock when page becomes hidden (switching Chrome tabs, minimizing)
document.addEventListener('visibilitychange', function() {
  if (document.hidden && confKey) lockConfidential();
});
// Auto-lock when switching to another app (Terminal, etc.)
// Delayed to avoid locking from 1Password popups or brief focus changes
let blurLockTimer = null;
window.addEventListener('blur', function() {
  if (confKey) {
    blurLockTimer = setTimeout(() => { if (confKey) lockConfidential(); }, 2000);
  }
});
window.addEventListener('focus', function() {
  clearTimeout(blurLockTimer);
});

// Check if first time (no encrypted data yet) and show hint
(async function() {
  try {
    const res = await fetch(API + '/api/confidential');
    const data = await res.json();
    if (!data.encrypted) {
      document.getElementById('conf-first-time').style.display = '';
    }
  } catch {}
})();

// Also lock when switching tabs within ttracker
const origSwitchTab = switchTab;
switchTab = function(tabName) {
  if (confKey && tabName !== 'confidential') lockConfidential();
  origSwitchTab(tabName);
};

// Initial load + auto-refresh
refresh();
loadProjects();
loadStickies();
loadGhRepos();
refreshPRs();
refreshPX();
refreshReleases();
refreshTimer = setInterval(refresh, 5000);
</script>

</body>
</html>`;
}

// ─── HTTP Server ─────────────────────────────────────────────────────────────

async function handleRequest(req, res) {
  try {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(getDashboardHTML());
      return;
    }

    if (req.url.startsWith('/api/')) {
      await handleAPI(req, res);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    console.error('Request error:', err.message);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
}

// ─── Startup ─────────────────────────────────────────────────────────────────

async function main() {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });

  // Kill any existing ttracker server on our port (only node processes)
  try {
    const { stdout } = await new Promise((resolve) => {
      exec(`lsof -ti:${PORT}`, (err, stdout) => resolve({ stdout: (stdout || '').trim() }));
    });
    if (stdout) {
      for (const pid of stdout.split('\n').filter(Boolean)) {
        // Only kill node processes to avoid killing unrelated services
        const cmdOut = await runCommand('ps', ['-p', pid, '-o', 'command=']);
        if (cmdOut.includes('node') && cmdOut.includes('server.js')) {
          try { process.kill(parseInt(pid)); } catch {}
          console.log('Stopped previous server');
        }
      }
      await new Promise(r => setTimeout(r, 500));
    }
  } catch {}

  // Stop existing shell daemon if running
  try {
    if (fs.existsSync(PID_FILE)) {
      const pid = fs.readFileSync(PID_FILE, 'utf8').trim();
      if (processIsRunning(pid)) {
        process.kill(parseInt(pid));
        console.log(`Stopped existing daemon (PID ${pid})`);
      }
      fs.unlinkSync(PID_FILE);
    }
  } catch {}

  // Take initial snapshot
  console.log('Taking initial snapshot...');
  await takeSnapshot();

  // Start periodic snapshots
  setInterval(() => takeSnapshot(), INTERVAL_MIN * 60 * 1000);

  // Start HTTP server
  const server = http.createServer(handleRequest);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\nttracker dashboard: http://localhost:${PORT}`);
    console.log(`Snapshot interval: ${INTERVAL_MIN} minutes`);
    console.log(`Permission mode: ${SAFE_MODE ? 'safe' : 'dangerously-skip-permissions'}`);
    console.log('');
  });

  // Open browser if --open flag
  if (process.argv.includes('--open')) {
    exec(`open http://localhost:${PORT}`);
  }
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
