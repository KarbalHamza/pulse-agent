/**
 * Pulse — Shopify OAuth Token Generator
 * Utilise l'URL de redirection existante: http://localhost/NewAppInstall
 */

const http = require('http');
const https = require('https');
const { exec } = require('child_process');
const readline = require('readline');

const CLIENT_ID     = process.env.CLIENT_ID     || 'YOUR_CLIENT_ID';
const CLIENT_SECRET = process.env.CLIENT_SECRET || 'YOUR_CLIENT_SECRET';
const SHOP          = process.env.SHOP          || 'your-store.myshopify.com';
const REDIRECT_URI  = process.env.REDIRECT_URI  || 'http://localhost/NewAppInstall';
const SCOPES        = [
  'read_products',
  'read_inventory',
  'read_themes',
  'write_script_tags',
  'read_orders',
  'write_webhooks',
  'read_customers',
].join(',');

const STATE = Math.random().toString(36).slice(2);

const AUTH_URL =
  `https://${SHOP}/admin/oauth/authorize` +
  `?client_id=${CLIENT_ID}` +
  `&scope=${encodeURIComponent(SCOPES)}` +
  `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
  `&state=${STATE}`;

function exchangeCode(code) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code });
    const options = {
      hostname: SHOP,
      path: '/admin/oauth/access_token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('Réponse invalide: ' + data)); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Mode 1 : serveur local port 80 (nécessite sudo)
function tryServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/NewAppInstall') { res.writeHead(404); res.end(); return; }

    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');

    if (error) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h2 style="color:red">Erreur: ${error}</h2>`);
      console.error('\n❌ Shopify a refusé:', error);
      server.close(); return;
    }

    if (!code) { res.writeHead(400); res.end('code manquant'); return; }

    console.log('\n✅ Code reçu ! Échange en cours...');
    try {
      const result = await exchangeCode(code);
      if (result.access_token) {
        printToken(result);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(successPage(result.access_token, result.scope));
      } else {
        console.error('❌ Erreur:', result);
        res.writeHead(500); res.end(JSON.stringify(result));
      }
    } catch (err) {
      console.error('❌', err.message);
      res.writeHead(500); res.end(err.message);
    }
    server.close();
  });

  server.on('error', (err) => {
    if (err.code === 'EACCES') {
      console.log('\n⚠️  Port 80 non accessible. Passage en mode manuel...\n');
      manualMode();
    } else if (err.code === 'EADDRINUSE') {
      console.log('\n⚠️  Port 80 occupé. Passage en mode manuel...\n');
      manualMode();
    } else {
      console.error('Erreur serveur:', err.message);
      manualMode();
    }
  });

  server.listen(80, () => {
    console.log('✅ Serveur local démarré sur le port 80');
    console.log('\n🌐 Ouverture du navigateur...');
    exec(`open -a "Brave Browser" "${AUTH_URL}"`);
    console.log('\nEn attente de l\'autorisation Shopify...');
    console.log('(Autorise l\'app dans ton navigateur)');
  });
}

// Mode 2 : l'utilisateur colle l'URL de redirection manuellement
function manualMode() {
  console.log('='.repeat(60));
  console.log('📋 MODE MANUEL');
  console.log('='.repeat(60));
  console.log('\n1. Ouvre cette URL dans ton navigateur :');
  console.log('\n' + AUTH_URL + '\n');
  console.log('2. Clique "Installer l\'application" dans Shopify');
  console.log('3. Le navigateur va afficher une erreur (page non trouvée)');
  console.log('   C\'est NORMAL — copie l\'URL complète depuis la barre d\'adresse');
  console.log('\n   Elle ressemble à:');
  console.log('   http://localhost/NewAppInstall?code=XXXXX&hmac=...&state=...\n');

  exec(`open -a "Brave Browser" "${AUTH_URL}"`);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('4. Colle l\'URL complète ici et appuie sur Entrée :\n> ', async (input) => {
    rl.close();
    try {
      const url = new URL(input.trim());
      const code = url.searchParams.get('code');
      if (!code) { console.error('❌ Pas de "code" dans l\'URL. Réessaie.'); process.exit(1); }
      console.log('\n✅ Code extrait ! Échange en cours...');
      const result = await exchangeCode(code);
      if (result.access_token) {
        printToken(result);
      } else {
        console.error('❌ Erreur Shopify:', result);
      }
    } catch (err) {
      console.error('❌ URL invalide:', err.message);
    }
    process.exit(0);
  });
}

function printToken(result) {
  console.log('\n' + '='.repeat(60));
  console.log('🎉  TOKEN OBTENU AVEC SUCCÈS !');
  console.log('='.repeat(60));
  console.log('\nSHOPIFY_ACCESS_TOKEN=' + result.access_token);
  console.log('\nScopes : ' + result.scope);
  console.log('='.repeat(60));
  console.log('\n➡️  Copie ce token dans backend/.env et workers/.env\n');
}

function successPage(token, scope) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Pulse — Token OK</title></head>
<body style="font-family:monospace;padding:40px;background:#0f172a;color:#e2e8f0">
  <h2 style="color:#22c55e">✅ Token obtenu !</h2>
  <pre style="background:#1e293b;padding:20px;border-radius:8px;color:#86efac;font-size:13px">SHOPIFY_ACCESS_TOKEN=${token}</pre>
  <p>Scopes: <code style="color:#60a5fa">${scope}</code></p>
  <p style="color:#64748b">Copie ce token dans tes fichiers .env, puis ferme cette fenêtre.</p>
</body></html>`;
}

// Lance d'abord le serveur, fallback en mode manuel si port 80 inaccessible
console.log('='.repeat(60));
console.log('🚀 Pulse — Générateur de Token Shopify OAuth');
console.log('='.repeat(60));
tryServer();
