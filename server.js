// Serveur de paiement Wave / Orange Money (via PayDunya) et de codes
// d'activation pour l'appli "Plan comptable SYSCOHADA".
//
// Flux :
//  1. L'appli appelle POST /api/checkout -> on crée une facture PayDunya,
//     on renvoie l'URL de paiement (Wave / Orange Money / Free Money).
//  2. Le client paie sur la page PayDunya.
//  3. PayDunya notifie POST /webhook/paydunya (IPN) -> on reconfirme le
//     paiement auprès de PayDunya, puis on génère un code d'activation.
//  4. Le client revient sur GET /success?token=... -> on affiche le code.
//  5. L'appli appelle GET /api/verify-code?code=... pour activer le Premium.

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');
const fetch = require('node-fetch');

const app = express();
app.use(cors()); // en production, vous pouvez restreindre à votre domaine d'appli
app.use(express.json());
app.use(express.urlencoded({ extended: true })); // PayDunya envoie l'IPN en urlencoded

const {
  PAYDUNYA_MASTER_KEY,
  PAYDUNYA_PRIVATE_KEY,
  PAYDUNYA_TOKEN,
  PAYDUNYA_MODE = 'sandbox',
  STORE_NAME = 'Plan Comptable SYSCOHADA',
  STORE_RETURN_URL = 'http://localhost:3000/success',
  PREMIUM_PRICE = '2000',
  MAX_ACTIVATIONS_PER_CODE = '2',
  DB_PATH = './db.json',
  PORT = 3000,
} = process.env;

const PAYDUNYA_BASE =
  PAYDUNYA_MODE === 'live'
    ? 'https://app.paydunya.com/api/v1'
    : 'https://app.paydunya.com/sandbox-api/v1';

function paydunyaHeaders() {
  return {
    'Content-Type': 'application/json',
    'PAYDUNYA-MASTER-KEY': PAYDUNYA_MASTER_KEY,
    'PAYDUNYA-PRIVATE-KEY': PAYDUNYA_PRIVATE_KEY,
    'PAYDUNYA-TOKEN': PAYDUNYA_TOKEN,
  };
}

// ---------- Stockage (fichier JSON) ----------
// Simple et suffisant pour un petit volume de ventes. Voir le README pour
// le point important sur la persistance du fichier en production.
function loadDb() {
  try {
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  } catch (e) {
    return { orders: {} }; // orders[invoiceToken] = { code, status, activations }
  }
}
function saveDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

function generateCode() {
  // Format lisible : PC-XXXX-XXXX (facile à recopier depuis un SMS)
  const part = () => crypto.randomInt(1000, 9999);
  return `PC-${part()}-${part()}`;
}

// ---------- 1. Créer un paiement ----------
app.post('/api/checkout', async (req, res) => {
  try {
    const amount = parseInt(PREMIUM_PRICE, 10);
    const body = {
      invoice: {
        total_amount: amount,
        description: 'Plan Comptable SYSCOHADA — Version Premium',
      },
      store: {
        name: STORE_NAME,
        return_url: STORE_RETURN_URL,
      },
    };

    const r = await fetch(`${PAYDUNYA_BASE}/checkout-invoice/create`, {
      method: 'POST',
      headers: paydunyaHeaders(),
      body: JSON.stringify(body),
    });
    const data = await r.json();

    if (data.response_code !== '00') {
      console.error('Erreur création facture PayDunya:', data);
      return res.status(502).json({ error: 'Impossible de créer le paiement.' });
    }

    // On enregistre la commande en attente
    const db = loadDb();
    db.orders[data.token] = {
      status: 'pending',
      code: null,
      activations: 0,
      created_at: new Date().toISOString(),
    };
    saveDb(db);

    res.json({ url: data.response_text, token: data.token });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// ---------- 2. Webhook PayDunya (IPN) ----------
app.post('/webhook/paydunya', async (req, res) => {
  try {
    // PayDunya envoie les données sous la clé "data"
    const payload = req.body.data ? JSON.parse(req.body.data) : req.body;
    const token = payload && payload.invoice && payload.invoice.token
      ? payload.invoice.token
      : payload.token;

    if (!token) return res.status(400).send('token manquant');

    // On NE FAIT JAMAIS confiance uniquement à l'IPN : on reconfirme
    // directement auprès de PayDunya avant de générer le code.
    const r = await fetch(`${PAYDUNYA_BASE}/checkout-invoice/confirm/${token}`, {
      headers: paydunyaHeaders(),
    });
    const confirm = await r.json();

    if (confirm.response_code === '00' && confirm.invoice && confirm.invoice.status === 'completed') {
      const db = loadDb();
      const order = db.orders[token] || { activations: 0 };
      if (!order.code) {
        order.code = generateCode();
      }
      order.status = 'paid';
      db.orders[token] = order;
      saveDb(db);
    }

    res.status(200).send('OK');
  } catch (e) {
    console.error(e);
    res.status(500).send('erreur');
  }
});

// ---------- 3. Page de retour après paiement ----------
app.get('/success', (req, res) => {
  const token = req.query.token || req.query.invoice_token;
  const db = loadDb();
  const order = token ? db.orders[token] : null;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  if (order && order.code) {
    res.send(`<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Paiement confirmé</title></head>
      <body style="font-family:sans-serif; max-width:420px; margin:3rem auto; text-align:center; padding:0 1rem;">
        <h2>Paiement confirmé ✅</h2>
        <p>Copiez ce code et collez-le dans l'appli, dans "Premium" :</p>
        <p style="font-family:monospace; font-size:1.5rem; background:#f1e4c4; padding:0.8rem; border-radius:8px; letter-spacing:1px;">${order.code}</p>
        <p style="color:#666; font-size:0.9rem;">Conservez ce code, il vous permet d'activer Premium sur ${MAX_ACTIVATIONS_PER_CODE} appareil(s).</p>
      </body></html>`);
  } else {
    res.send(`<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Paiement en cours</title>
      <meta http-equiv="refresh" content="3"></head>
      <body style="font-family:sans-serif; max-width:420px; margin:3rem auto; text-align:center; padding:0 1rem;">
        <h2>Confirmation en cours…</h2>
        <p>Le paiement est en cours de traitement. Cette page se rafraîchit automatiquement.</p>
      </body></html>`);
  }
});

// ---------- 4. Vérification de code (appelée par l'appli) ----------
app.get('/api/verify-code', (req, res) => {
  const code = (req.query.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ valid: false, error: 'Code manquant.' });

  const db = loadDb();
  const order = Object.values(db.orders).find(
    (o) => o.status === 'paid' && o.code === code
  );

  if (!order) {
    return res.json({ valid: false, error: 'Code invalide ou introuvable.' });
  }

  const maxAct = parseInt(MAX_ACTIVATIONS_PER_CODE, 10);
  if (order.activations >= maxAct) {
    return res.json({ valid: false, error: "Ce code a atteint son nombre maximal d'activations." });
  }

  order.activations += 1;
  saveDb(db);
  res.json({ valid: true });
});

app.get('/', (req, res) => res.send('Backend Plan Comptable Premium — OK'));

app.listen(PORT, () => console.log(`Serveur démarré sur le port ${PORT}`));
