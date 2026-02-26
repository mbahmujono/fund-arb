import { dev } from '$app/environment';

const SITE_PASSWORD = process.env.SITE_PASSWORD || 'changeme';

export async function handle({ event, resolve }) {
    const url = new URL(event.request.url);

    // Skip password for the login endpoint itself
    if (url.pathname === '/api/auth' || dev) {
        return resolve(event);
    }

    // Check cookie
    const authed = event.cookies.get('site_auth');
    if (authed === SITE_PASSWORD) {
        return resolve(event);
    }

    // Check if this is a login POST
    if (event.request.method === 'POST' && url.pathname === '/login') {
        const form = await event.request.formData();
        const password = form.get('password');

        if (password === SITE_PASSWORD) {
            const response = new Response(null, {
                status: 303,
                headers: { Location: '/' },
            });
            response.headers.append(
                'Set-Cookie',
                `site_auth=${SITE_PASSWORD}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${60 * 60 * 24 * 30}`
            );
            return response;
        }

        // Wrong password — show login page with error
        return new Response(loginPage(true), {
            status: 401,
            headers: { 'Content-Type': 'text/html' },
        });
    }

    // Show login page
    return new Response(loginPage(false), {
        status: 401,
        headers: { 'Content-Type': 'text/html' },
    });
}

function loginPage(error) {
    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Login — Funding Arbitrage</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #0a0e17;
      color: #e2e8f0;
      font-family: 'Outfit', system-ui, sans-serif;
    }
    .card {
      background: #111827;
      border: 1px solid #1e2230;
      border-radius: 14px;
      padding: 40px;
      width: 100%;
      max-width: 380px;
      text-align: center;
    }
    .logo {
      width: 48px; height: 48px;
      background: linear-gradient(135deg, #00e676, #2196f3);
      border-radius: 12px;
      display: flex; align-items: center; justify-content: center;
      font-weight: bold; font-size: 22px; color: #0a0e17;
      margin: 0 auto 20px;
    }
    h1 { font-size: 18px; margin-bottom: 6px; }
    .sub { font-size: 13px; color: #64748b; margin-bottom: 24px; }
    input {
      width: 100%;
      padding: 12px 16px;
      background: #0a0e17;
      border: 1px solid #1e2230;
      border-radius: 10px;
      color: #e2e8f0;
      font-family: 'JetBrains Mono', monospace;
      font-size: 14px;
      outline: none;
      margin-bottom: 16px;
    }
    input:focus { border-color: #2196f3; }
    button {
      width: 100%;
      padding: 12px;
      background: linear-gradient(135deg, #00c853, #00e676);
      color: #0a0e17;
      border: none;
      border-radius: 10px;
      font-weight: 600;
      font-size: 14px;
      cursor: pointer;
    }
    button:hover { opacity: 0.9; }
    .error {
      color: #ff5252;
      font-size: 12px;
      margin-bottom: 12px;
      font-family: monospace;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">δ</div>
    <h1>Funding Arbitrage</h1>
    <div class="sub">Enter password to access</div>
    ${error ? '<div class="error">Wrong password</div>' : ''}
    <form method="POST" action="/login">
      <input type="password" name="password" placeholder="Password" autofocus>
      <button type="submit">Enter</button>
    </form>
  </div>
</body>
</html>`;
}