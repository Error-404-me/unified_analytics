// Prints live activity for one project in the terminal, using the same WebSocket
// protocol the dashboard will use.
//
//   $env:UA_EMAIL = 'you@example.com'; $env:UA_PASSWORD = 'your password'
//   node apps/api/scripts/watch-live.mjs <projectId> [http://localhost:3001]
//
// (Environment variables keep the password out of your shell history and process list.)
const [projectId, api = 'http://localhost:3001'] = process.argv.slice(2);
const { UA_EMAIL: email, UA_PASSWORD: password } = process.env;
if (!projectId || !email || !password) {
  console.error('Usage: set UA_EMAIL and UA_PASSWORD, then: node watch-live.mjs <projectId> [apiUrl]');
  process.exit(1);
}

const login = await fetch(`${api}/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
if (!login.ok) {
  console.error(`Login failed (HTTP ${login.status}).`);
  process.exit(1);
}
const { accessToken } = await login.json();

const ws = new WebSocket(`${api.replace(/^http/, 'ws')}/realtime`);
ws.addEventListener('open', () => {
  ws.send(JSON.stringify({ type: 'auth', token: accessToken })); // first message, never in the URL
});
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(String(event.data));
  const time = new Date().toLocaleTimeString();
  switch (msg.type) {
    case 'auth_ok':
      console.log(`${time} connected; token valid until ${msg.expiresAt}`);
      ws.send(JSON.stringify({ type: 'subscribe', projectId }));
      break;
    case 'subscribed':
      console.log(`${time} watching ${msg.projectId}`);
      break;
    case 'active':
      console.log(`${time} ACTIVE NOW: ${msg.activeVisitors} (window ${msg.windowSeconds}s)`, msg.pages.map((p) => `${p.path}=${p.visitors}`).join(' '));
      break;
    case 'event':
      console.log(`${time} event  ${msg.event.type.padEnd(10)} ${msg.event.name} ${msg.event.path ?? ''}`);
      break;
    case 'error':
      console.log(`${time} ERROR ${msg.code}: ${msg.message}`);
      break;
  }
});
ws.addEventListener('close', (event) => {
  console.log(`closed (code ${event.code}${event.reason ? `: ${event.reason}` : ''})`);
  process.exit(0);
});
