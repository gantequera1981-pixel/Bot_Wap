// index.js - WhatsApp bot for agency "Engagement"
// Requirements implemented per spec (no Sheets/panel). Runs on Node >=18.

const fs = require('fs');
const path = require('path');
const Pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');

// ---- Load config ----
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, 'config', 'engagement.json');
if (!fs.existsSync(CONFIG_PATH)) {
  console.error('Missing config file at', CONFIG_PATH);
  process.exit(1);
}
const CFG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

// Paths & media
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth');
const SALUDO_IMG = path.join(__dirname, 'data', 'medios', 'saludo.jpg');
const QR_IMG_GENERIC = path.join(__dirname, 'data', 'medios', 'qr.jpg');
const REFS_DIR = path.join(__dirname, 'data', 'refs');

// State stores (in-memory)
const greeted = new Set(); // saludados por JID
const groupWarned = new Set(); // gruposSaludados por JID de grupo
const userState = new Map(); // JID -> { countryCode: 'BO'|'AR'|'MX' }

// Helpers
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
const nowISO = () => new Date().toISOString();

function stripAccents(str = '') {
  return str.normalize('NFD').replace(/\p{Diacritic}+/gu, '');
}

function normText(raw) {
  if (!raw) return '';
  return stripAccents(String(raw).trim().toLowerCase());
}

function pickBodyFromMessage(msg) {
  try {
    const m = msg.message || {};
    if (m.conversation) return m.conversation;
    if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
    if (m.imageMessage?.caption) return m.imageMessage.caption;
    if (m.videoMessage?.caption) return m.videoMessage.caption;
  } catch {}
  return '';
}

function parseOptionNumber(input) {
  const txt = normText(input);
  // Accept variants like "1", "1.", "1)", "1 -" etc.
  const m = txt.match(/^(\d{1,2})/);
  return m ? parseInt(m[1], 10) : NaN;
}

function countryFromInput(input) {
  const txt = normText(input);
  if (["1", "bolivia", "bo"].includes(txt)) return 'BO';
  if (["2", "argentina", "ar"].includes(txt)) return 'AR';
  if (["3", "mexico", "mx", "méxico"].includes(txt)) return 'MX';
  // Try to extract leading number too
  const n = parseOptionNumber(txt);
  if (n === 1) return 'BO';
  if (n === 2) return 'AR';
  if (n === 3) return 'MX';
  return null;
}

function currencySymbolBy(code) {
  const map = {
    BO: CFG.COUNTRIES?.bolivia?.symbol || 'Bs',
    AR: CFG.COUNTRIES?.argentina?.symbol || '$',
    MX: CFG.COUNTRIES?.mexico?.symbol || '$'
  };
  return map[code] || '$';
}

function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

async function sendImageIfExists(sock, jid, filePath, caption) {
  if (fs.existsSync(filePath)) {
    await sock.sendMessage(jid, { image: { url: filePath }, caption });
  } else {
    await sock.sendMessage(jid, { text: 'Imagen no disponible' });
  }
}

async function sendMenu(sock, jid, countryCode) {
  const t = CFG.TEXTS;
  const menuHeader = `*${t.menuTitle || 'Menú principal'}*`;
  const menuLines = (t.menu || []).join('\n');
  const message = `${menuHeader}\n${menuLines}`;
  await sock.sendMessage(jid, { text: message });
}

async function sendGreetingAndAskCountry(sock, jid) {
  const t = CFG.TEXTS;
  const greeting = `${t.greeting}\n${t.askCountry}`;
  if (fs.existsSync(SALUDO_IMG)) {
    await sock.sendMessage(jid, { image: { url: SALUDO_IMG }, caption: greeting });
  } else {
    await sock.sendMessage(jid, { text: greeting });
  }
}

async function notifyAdmins(sock, text) {
  const admins = CFG.ADMIN_JIDS || [];
  for (const admin of admins) {
    try { await sock.sendMessage(admin, { text }); } catch {}
  }
}

async function handlePortfolio(sock, jid) {
  // send ref1.jpg ... refN.jpg with delay; N determined by files present
  if (!fs.existsSync(REFS_DIR)) {
    await sock.sendMessage(jid, { text: 'Imagen no disponible' });
    return;
  }
  const files = fs.readdirSync(REFS_DIR)
    .filter(f => /^ref\d+\.jpg$/i.test(f))
    .sort((a,b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
  if (files.length === 0) {
    await sock.sendMessage(jid, { text: 'Imagen no disponible' });
    return;
  }
  for (const file of files) {
    const full = path.join(REFS_DIR, file);
    if (fs.existsSync(full)) {
      await sock.sendMessage(jid, { image: { url: full } });
      await wait(700); // small delay
    } else {
      await sock.sendMessage(jid, { text: 'Imagen no disponible' });
    }
  }
}

function buildServicesAndPrices(countryCode) {
  const sym = currencySymbolBy(countryCode);
  // These are placeholders; adjust figures in config if desired.
  return [
    `*Servicios y precios (${countryCode})*`,
    `Gestión de redes: Esencial (desde ${sym} 300), Pro (desde ${sym} 600), Full (desde ${sym} 900)` ,
    `Publicidad (Ads): Setup y optimización (honorarios desde ${sym} 400) — *el presupuesto de medios es aparte*`,
    `Branding & Creatividad: identidad y kit gráfico (desde ${sym} 700)`,
    `Sitios web & Landing pages: one‑page (desde ${sym} 1500)`
  ].join('\n');
}

function buildWhoWeAre() {
  return CFG.TEXTS?.whoWeAre || 'Somos Engagement, una agencia de marketing digital enfocada en resultados, creatividad y performance basada en datos.';
}

function buildPlan6() {
  return '*Gestión de Redes Sociales*\nPlanifica, crea y publica contenidos; calendarización; moderación básica; reportes periódicos; requisitos: acceso a cuentas, brief, logos e imágenes.';
}

function buildPlan7() {
  return '*Publicidad y Performance (Ads)*\nEstrategia de campañas, configuración, seguimiento y optimización continua; reportes; requisitos: objetivo, presupuesto de medios, assets creativos.';
}

async function handlePayments(sock, jid, countryCode) {
  const paymentCfg = CFG.PAYMENT?.[countryCode];
  const intro = CFG.TEXTS?.paymentIntro || 'Información de pago y facturación. Si necesitas ayuda, elige 4 para hablar con un asesor.';
  let lines = [intro, '']
  if (!paymentCfg) {
    lines.push('Detalles de pago no configurados para tu país.');
    await sock.sendMessage(jid, { text: lines.join('\n') });
    return;
  }
  if (countryCode === 'BO') {
    if (paymentCfg.qrPath) {
      const p = path.isAbsolute(paymentCfg.qrPath) ? paymentCfg.qrPath : path.join(__dirname, paymentCfg.qrPath);
      await sendImageIfExists(sock, jid, p, 'QR de pago');
    } else {
      await sock.sendMessage(jid, { text: 'Imagen no disponible' });
    }
    lines.push(`Banco: ${paymentCfg.bank}`);
    lines.push(`Cuenta: ${paymentCfg.account}`);
    lines.push(`Titular: ${paymentCfg.holder}`);
    if (paymentCfg.notes) lines.push(paymentCfg.notes);
  } else if (countryCode === 'AR') {
    if (paymentCfg.qrPath) {
      const p = path.isAbsolute(paymentCfg.qrPath) ? paymentCfg.qrPath : path.join(__dirname, paymentCfg.qrPath);
      await sendImageIfExists(sock, jid, p, 'QR de pago');
    } else {
      await sock.sendMessage(jid, { text: 'Imagen no disponible' });
    }
    if (paymentCfg.cbu) lines.push(`CBU: ${paymentCfg.cbu}`);
    if (paymentCfg.alias) lines.push(`Alias: ${paymentCfg.alias}`);
    if (paymentCfg.holder) lines.push(`Titular: ${paymentCfg.holder}`);
    if (paymentCfg.notes) lines.push(paymentCfg.notes);
  } else if (countryCode === 'MX') {
    if (paymentCfg.clabe) lines.push(`CLABE: ${paymentCfg.clabe}`);
    if (paymentCfg.bank) lines.push(`Banco: ${paymentCfg.bank}`);
    if (paymentCfg.holder) lines.push(`Titular: ${paymentCfg.holder}`);
    if (paymentCfg.notes) lines.push(paymentCfg.notes);
  }
  lines.push('\nPor favor comparte tu comprobante para agilizar la facturación.');
  await sock.sendMessage(jid, { text: lines.join('\n') });

  await notifyAdmins(sock, `Aviso: cliente revisa formas de pago (${countryCode}). JID=${jid} @ ${nowISO()}`);
}

async function main() {
  ensureDir(AUTH_DIR);
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    printQRInTerminal: false, // we handle QR ourselves for PNG + terminal
    auth: state,
    logger: Pino({ level: 'info' })
  });

  // QR handling
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        // Terminal QR
        qrcodeTerminal.generate(qr, { small: true });
        console.log('\
Scan this QR above or open:');
        const qrURL = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(qr)}`;
        console.log(qrURL);
        // Save PNG
        await qrcode.toFile('qr-login.png', qr, { margin: 2, width: 512 });
        console.log('Saved QR to qr-login.png');
      } catch (e) {
        console.error('Error generating QR PNG:', e?.message || e);
      }
    }

    if (connection === 'close') {
      const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log('connection closed', lastDisconnect?.error, 'reconnect', shouldReconnect);
      if (shouldReconnect) {
        // Reconnect with a short delay
        setTimeout(main, 2_000);
      } else {
        console.log('Logged out. Delete auth to re-scan.');
      }
    } else if (connection === 'open') {
      console.log('✅ WhatsApp connected as', sock.user?.id);
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // Message handling
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    try {
      if (type !== 'notify') return;
      for (const msg of messages) {
        const jid = jidNormalizedUser(msg.key.remoteJid);
        const isGroup = jid.endsWith('@g.us');
        const me = sock.user?.id;
        const fromMe = msg.key.fromMe || msg.key.participant === me;
        if (fromMe) continue; // ignore our own messages

        const body = pickBodyFromMessage(msg);
        const bodyNorm = normText(body);
        if (!bodyNorm && !isGroup) {
          // If empty text (e.g., sticker), still enforce greeting/country/menu flow
        }

        // Admin commands (logout)
        if (!isGroup && CFG.ADMIN_JIDS?.includes(jid)) {
          if (bodyNorm.includes('cerrar sesion') || bodyNorm.includes('logout')) {
            await sock.sendMessage(jid, { text: 'Cerrando sesión y borrando credenciales…' });
            try { await sock.logout(); } catch {}
            try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
            await sock.sendMessage(jid, { text: 'Listo. El proceso finalizará ahora.' });
            setTimeout(() => process.exit(0), 500);
            return;
          }
        }

        // Group behavior
        if (isGroup) {
          if (!groupWarned.has(jid)) {
            groupWarned.add(jid);
            await sock.sendMessage(jid, { text: 'Soy el asistente de Engagement. Escríbeme al privado.' });
          }
          continue; // never chat further in groups
        }

        // Private chat behavior
        if (!greeted.has(jid)) {
          greeted.add(jid);
          await sendGreetingAndAskCountry(sock, jid);
          continue;
        }

        const state = userState.get(jid) || {};
        if (!state.countryCode) {
          const cc = countryFromInput(bodyNorm);
          if (!cc) {
            await sendGreetingAndAskCountry(sock, jid);
            continue;
          }
          state.countryCode = cc;
          userState.set(jid, state);
          await sendMenu(sock, jid, cc);
          continue;
        }

        // We have a country; parse menu options
        const n = parseOptionNumber(bodyNorm);
        // Also accept text keywords
        const txt = bodyNorm;
        const isBack = /\bvolver\b|\bmenu\b/.test(txt);

        if (isNaN(n) && !isBack) {
          // Try text-based routing
          if (txt.includes('servicio') || txt.includes('precio')) {
            await sock.sendMessage(jid, { text: buildServicesAndPrices(state.countryCode) });
            return;
          }
          if (txt.includes('quienes somos') || txt.includes('quien es') || txt.includes('somos')) {
            await sock.sendMessage(jid, { text: buildWhoWeAre() });
            return;
          }
          if (txt.includes('portafolio') || txt.includes('caso')) {
            await handlePortfolio(sock, jid);
            return;
          }
          if (txt.includes('asesor') || txt.includes('vendedor') || txt.includes('hablar')) {
            await sock.sendMessage(jid, { text: CFG.TEXTS?.contactSales || 'En un momento un asesor de Engagement te atenderá.' });
            await notifyAdmins(sock, `Aviso: cliente solicita asesor. JID=${jid}, pais=${state.countryCode}, ${nowISO()}`);
            return;
          }
          if (txt.includes('pago') || txt.includes('factura') || txt.includes('facturacion') || txt.includes('facturación')) {
            await handlePayments(sock, jid, state.countryCode);
            return;
          }
          if (txt.includes('gestion') || txt.includes('redes')) {
            await sock.sendMessage(jid, { text: buildPlan6() });
            return;
          }
          if (txt.includes('publicidad') || txt.includes('ads') || txt.includes('performance')) {
            await sock.sendMessage(jid, { text: buildPlan7() });
            return;
          }
          // Fallback: show menu
          await sendMenu(sock, jid, state.countryCode);
          return;
        }

        const option = isBack ? 8 : n;
        switch (option) {
          case 1:
            await sock.sendMessage(jid, { text: buildServicesAndPrices(state.countryCode) });
            break;
          case 2:
            await sock.sendMessage(jid, { text: buildWhoWeAre() });
            break;
          case 3:
            await handlePortfolio(sock, jid);
            break;
          case 4:
            await sock.sendMessage(jid, { text: CFG.TEXTS?.contactSales || 'En un momento un asesor de Engagement te atenderá.' });
            await notifyAdmins(sock, `Aviso: cliente solicita asesor. JID=${jid}, pais=${state.countryCode}, ${nowISO()}`);
            break;
          case 5:
            await handlePayments(sock, jid, state.countryCode);
            break;
          case 6:
            await sock.sendMessage(jid, { text: buildPlan6() });
            break;
          case 7:
            await sock.sendMessage(jid, { text: buildPlan7() });
            break;
          case 8:
          default:
            await sendMenu(sock, jid, state.countryCode);
            break;
        }
      }
    } catch (err) {
      console.error('messages.upsert error:', err);
    }
  });
}

main().catch((e) => console.error('Fatal error:', e));