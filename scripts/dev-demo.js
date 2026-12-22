// Dev visual harness: the shared mock LAPI (tests/lapi-mock.js) behind the real server.js on one local port.
// Same fixtures as `tests/render.test.js` — one recidivist IP with 3 expired seed bans plus 24 alerts spread over
// the last week (stamps anchored to "now" so the 7-day first-run window and the 14-day chart window hold them) — so
// opening http://127.0.0.1:<port> in a browser shows populated cards, charts and grids, no real CrowdSec needed.
// Usage: node scripts/dev-demo.js [dataDir]   (Ctrl+C stops both servers)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mockLapi, isoHoursFromNow, alert, decision } from '../tests/lapi-mock.js';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ALERT_IP = '203.0.1.13';

// 24 alerts across 8 day-groups (150 h → 17 h ago): every group lands inside the 7-day first-run window, and the
// sparkline gets several positive bars with quiet stubs around them. [day index, scenario, events, ip, country]
const DAY_HOURS_AGO = [150, 131, 112, 93, 74, 55, 36, 17];
const ALERT_FIXTURE = [
  [0, 'crowdsecurity:sshd-max', 300, '198.51.100.7', 'US'],
  [0, 'ssh:bfs', 50, ALERT_IP, 'US'],
  [1, 'crowdsecurity:http-probefinding', 420, '198.51.100.9', 'DE'],
  [1, 'crowdsecurity:phishing-domains', 88, ALERT_IP, 'US'],
  [1, 'crowdsecurity:radosmd-rce', 12, '198.51.100.30', 'JP'],
  [1, 'crowdsecurity:sqli-discovery', 64, '198.51.100.30', 'JP'],
  [1, 'crowdsecurity:ssh-badlogin', 512, '198.51.100.7', 'US'],
  [2, 'crowdsecurity:cve-cve-2025-29927', 40, ALERT_IP, 'US'],
  [2, 'crowdsecurity:jwt-forge', 7, '198.51.100.30', 'JP'],
  [2, 'crowdsecurity:http-crawl-non_statics', 190, '198.51.100.7', 'US'],
  [2, 'crowdsecurity:scan-directory', 35, '45.155.20.9', 'RU'],
  [2, 'crowdsecurity:wordpress-bruteforce', 74, '45.155.20.9', 'RU'],
  [3, 'crowdsecurity:ssh-brute-force', 260, '45.155.20.9', 'RU'],
  [3, 'crowdsecurity:sql-injection-attempt', 380, ALERT_IP, 'US'],
  [3, 'crowdsecurity:xss-attempt', 60, '198.51.100.7', 'US'],
  [4, 'crowdsecurity:sshpbrute', 900, '45.155.20.9', 'RU'],
  [4, 'crowdsecurity:l_amp_wplogin', 45, '198.51.100.30', 'JP'],
  [5, 'crowdsecurity:probe-http', 32, '45.155.20.9', 'RU'],
  [5, 'crowdsecurity:ssh-max-auth-failures', 44, '198.51.100.7', 'US'],
  [5, 'crowdsecurity:phishing-domains', 330, ALERT_IP, 'US'],
  [6, 'crowdsecurity:cve-2025-29927', 2886, '45.155.20.9', 'RU'],
  [6, 'crowdsecurity:http-crawl-non_statics', 1431, ALERT_IP, 'US'],
  [7, 'crowdsecurity:sshd-max', 1145, '198.51.100.7', 'US'],
  [7, 'crowdsecurity:radosmd-rce', 490, '198.51.100.30', 'JP'],
];

const mock = await mockLapi({
  machine: 'demo', password: 'demo', bouncerKey: 'demo-bk',
  alerts: ALERT_FIXTURE.map(([day, scenario, events, ip, cn], i) =>
    alert(i + 1, isoHoursFromNow(-DAY_HOURS_AGO[day]), { scenario, events_count: events, source: { ip, cn } })),
  expired: [10, 11, 12].map((id) => decision(id, ALERT_IP, '-24h', { scenario: 'crowdsecurity/ssh-bf', origin: 'crowdsec' })),
});
const dataDir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'perma-demo-'));
const child = spawn(process.execPath, [path.join(HERE, '..', 'server.js')], {
  env: { ...process.env, PERMABAN_DATA_DIR: dataDir, PERMABAN_PORT: process.env.DEMO_PORT || '8790',
    PERMABAN_START_PAUSED: '1', PERMABAN_BLOCKLIST_ENABLED: '0',   // offline demo: the imported list stays off
    PERMABAN_LAPI_URL: mock.url, PERMABAN_LAPI_MACHINE: 'demo', PERMABAN_LAPI_PASSWORD: 'demo', PERMABAN_LAPI_BOUNCER_KEY: 'demo-bk' },
  stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
});
child.on('exit', (code) => { mock.close(); process.exit(code ?? 0); });