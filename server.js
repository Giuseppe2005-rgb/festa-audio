
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const webpush = require("web-push");
const compression = require("compression");

const app = express();
const PORT = process.env.PORT || 10000;

app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.use(compression({ threshold: 1024, level: 6 }));
app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  lastModified: true,
  maxAge: "1d",
  setHeaders(res, filePath) {
    if (path.basename(filePath) === "index.html" || path.basename(filePath) === "sw.js") {
      res.setHeader("Cache-Control", "no-cache");
    } else {
      res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
    }
  }
}));

// Endpoint leggero per verificare che il processo Node sia pronto.
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

// CONFIGURAZIONE
const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "https://festa-audio.onrender.com";

const PHOTO_BUCKET = "ricordi-sofia";
const REDIRECT_URI = "https://festa-audio.onrender.com/auth/callback";
const MEZZANOTTE = new Date("2026-12-20T00:00:00+01:00");

// Cache brevi condivise tra visitatori per ridurre le chiamate ai servizi esterni.
const photoCache = { expiresAt: 0, payload: null };
const dedicheCache = { expiresAt: 0, payload: null };
const publicSpotifyCache = { expiresAt: 0, payload: null };
let publicSpotifyPending = null;
function invalidatePublicSpotifyCache() { publicSpotifyCache.expiresAt = 0; publicSpotifyCache.payload = null; }

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

const SCOPES = [
  "user-read-playback-state",
  "user-read-currently-playing",
  "user-modify-playback-state",
  "user-read-private",
  "playlist-read-private",
  "playlist-read-collaborative"
].join(" ");

let spotifyTokens = {
  accessToken: null,
  refreshToken: null,
  expiresAt: 0
};
let spotifyTokensLoaded = false;
let spotifyTokensLoadPromise = null;
let spotifyTokensRetryAt = 0;
let spotifyRefreshPromise = null;
let spotifyPersistenceAvailable = null;

const loginStates = new Map();
const adminSessions = new Map();

// SESSIONI AMMINISTRATORE
function getSession(req) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/admin_session=([^;]+)/);

  if (!match) return null;

  const session = match[1];
  const expires = adminSessions.get(session);

  if (!expires || expires < Date.now()) {
    adminSessions.delete(session);
    return null;
  }

  return session;
}

function requireAdmin(req, res, next) {
  if (!getSession(req)) {
    return res.status(401).json({
      error: "Devi accedere come amministratore."
    });
  }

  next();
}

function requireSpotifyConfig() {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    throw new Error("Configurazione Spotify mancante su Render.");
  }
}

function handleError(res, error) {
  const status = Number(error.statusCode);
  const responseStatus = status >= 400 && status < 600 ? status : 400;
  if (responseStatus >= 500) {
    console.error(error);
  } else {
    console.warn("Richiesta non completata:", error.message || "Errore client.");
  }
  res.status(responseStatus).json({
    error: error.message || "Si è verificato un errore."
  });
}

// CONFIGURAZIONE SUPABASE
function requireSupabaseConfig() {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    throw new Error("Configurazione Supabase mancante su Render.");
  }
}

function requireDedicheConfig() {
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("Configurazione dediche mancante su Render.");
  }
}

function supabaseHeaders(extra = {}) {
  return {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    ...extra
  };
}

function supabasePublicHeaders(extra = {}) {
  return {
    apikey: SUPABASE_PUBLISHABLE_KEY,
    Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
    ...extra
  };
}

// Legge risposte JSON senza far cadere il server quando un provider restituisce
// HTML, testo semplice o un body vuoto.
async function readJsonResponse(response) {
  const raw = await response.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_) {
    return { raw: raw.slice(0, 300) };
  }
}

// TOKEN SPOTIFY: archivio persistente nel database Supabase già configurato.
// La tabella viene creata con il file supabase/spotify_tokens.sql.
async function loadSpotifyTokens() {
  if (spotifyTokensLoaded) return;
  if (spotifyTokensLoadPromise) return spotifyTokensLoadPromise;
  if (Date.now() < spotifyTokensRetryAt) return;

  spotifyTokensLoadPromise = (async () => {
    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
      spotifyPersistenceAvailable = false;
      spotifyTokensLoaded = true;
      return;
    }

    try {
      const response = await fetch(
        `${SUPABASE_URL}/rest/v1/spotify_tokens?select=access_token,refresh_token,expires_at&id=eq.primary&limit=1`,
        { headers: supabaseHeaders() }
      );
      const data = await readJsonResponse(response);

      if (!response.ok) {
        const missingTable = response.status === 404 ||
          data.code === "42P01" ||
          data.code === "PGRST205";
        if (missingTable) {
          spotifyPersistenceAvailable = false;
          spotifyTokensLoaded = true;
          console.warn("Archivio Spotify non ancora inizializzato: applicare supabase/spotify_tokens.sql.");
          return;
        }
        throw new Error(data.message || data.error || "Archivio Spotify non raggiungibile.");
      }

      const saved = Array.isArray(data) ? data[0] : null;
      if (saved && saved.refresh_token) {
        spotifyTokens = {
          accessToken: saved.access_token || null,
          refreshToken: saved.refresh_token,
          expiresAt: Number(saved.expires_at) || 0
        };
      }
      spotifyPersistenceAvailable = true;
      spotifyTokensLoaded = true;
    } catch (error) {
      spotifyPersistenceAvailable = false;
      spotifyTokensRetryAt = Date.now() + 60000;
      console.error("Lettura archivio Spotify non riuscita:", error.message);
      // Evita richieste ripetute: in caso di errore temporaneo riprova dopo un minuto.
    } finally {
      spotifyTokensLoadPromise = null;
    }
  })();

  return spotifyTokensLoadPromise;
}

async function saveSpotifyTokens() {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !spotifyTokens.refreshToken) {
    spotifyPersistenceAvailable = false;
    return false;
  }

  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/spotify_tokens?on_conflict=id`,
    {
      method: "POST",
      headers: supabaseHeaders({
        "Content-Type": "application/json",
        "Prefer": "resolution=merge-duplicates,return=minimal"
      }),
      body: JSON.stringify({
        id: "primary",
        access_token: spotifyTokens.accessToken,
        refresh_token: spotifyTokens.refreshToken,
        expires_at: spotifyTokens.expiresAt,
        updated_at: new Date().toISOString()
      })
    }
  );

  const data = await readJsonResponse(response);
  if (!response.ok) {
    spotifyPersistenceAvailable = false;
    throw new Error(data.message || data.error || "Salvataggio token Spotify non riuscito.");
  }
  spotifyPersistenceAvailable = true;
  return true;
}

// PROTEZIONE BASE CONTRO SPAM DEDICHE
const dedicheRateLimit = new Map();

function checkDedicheLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const maxRequests = 5;

  let entry = dedicheRateLimit.get(ip);

  if (!entry || now - entry.start > windowMs) {
    entry = {
      start: now,
      count: 0
    };
  }

  if (entry.count >= maxRequests) {
    return res.status(429).json({
      error: "Hai inviato troppe dediche. Riprova tra qualche minuto."
    });
  }

  entry.count++;
  dedicheRateLimit.set(ip, entry);

  next();
}

// CONFIGURAZIONE FOTO
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024
  },
  fileFilter: (req, file, callback) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/webp"
    ];

    if (!allowed.includes(file.mimetype)) {
      return callback(
        new Error("Puoi caricare solo immagini JPG, PNG o WEBP.")
      );
    }

    callback(null, true);
  }
});

// ELENCO FOTO PUBBLICHE
app.get("/api/photos", async (req, res) => {
  try {
    requireSupabaseConfig();
    if (photoCache.payload && Date.now() < photoCache.expiresAt) {
      return res.set("Cache-Control", "no-store").json(photoCache.payload);
    }

    const response = await fetch(
      `${SUPABASE_URL}/storage/v1/object/list/${PHOTO_BUCKET}`,
      {
        method: "POST",
        headers: supabaseHeaders({
          "Content-Type": "application/json"
        }),
        body: JSON.stringify({
          prefix: "",
          limit: 100,
          offset: 0,
          sortBy: {
            column: "created_at",
            order: "desc"
          }
        })
      }
    );

    const data = await readJsonResponse(response);

    if (!response.ok) {
      throw new Error(
        data.message || data.error || "Impossibile caricare l'album."
      );
    }

    const photos = data
      .filter(file => file.name && file.id)
      .map(file => ({
        name: file.name,
        url:
          `${SUPABASE_URL}/storage/v1/object/public/` +
          `${PHOTO_BUCKET}/${encodeURIComponent(file.name)}`,
        created_at: file.created_at || null
      }));

    const payload = { photos };
    photoCache.payload = payload;
    photoCache.expiresAt = Date.now() + 20000;
    res.set("Cache-Control", "no-store").json(payload);
  } catch (error) {
    handleError(res, error);
  }
});

// CARICAMENTO FOTO
app.post(
  "/api/photos/upload",
  upload.single("photo"),
  async (req, res) => {
    try {
      requireSupabaseConfig();

      if (!req.file) {
        throw new Error("Seleziona prima una fotografia.");
      }

      const extensions = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp"
      };

      const extension = extensions[req.file.mimetype];
      const filename = `${crypto.randomUUID()}.${extension}`;

      const response = await fetch(
        `${SUPABASE_URL}/storage/v1/object/${PHOTO_BUCKET}/${filename}`,
        {
          method: "POST",
          headers: supabaseHeaders({
            "Content-Type": req.file.mimetype,
            "x-upsert": "false"
          }),
          body: req.file.buffer
        }
      );

      const data = await readJsonResponse(response);

      if (!response.ok) {
        throw new Error(
          data.message || data.error || "Caricamento non riuscito."
        );
      }

      photoCache.payload = null;
      photoCache.expiresAt = 0;
      res.json({
        success: true,
        message: "Fotografia caricata!",
        url:
          `${SUPABASE_URL}/storage/v1/object/public/` +
          `${PHOTO_BUCKET}/${encodeURIComponent(filename)}`
      });
    } catch (error) {
      handleError(res, error);
    }
  }
);

// ======================================
// DEDICHE - LETTURA PUBBLICA
// ======================================
app.get("/api/dediche", async (req, res) => {
  try {
    requireDedicheConfig();

    // Le dediche non vengono nemmeno lette da Supabase prima della mezzanotte.
    if (Date.now() < MEZZANOTTE.getTime()) {
      return res.json({
        success: true,
        released: false,
        releaseAt: MEZZANOTTE.toISOString(),
        dediche: []
      });
    }

    if (dedicheCache.payload && Date.now() < dedicheCache.expiresAt) {
      return res.set("Cache-Control", "no-store").json(dedicheCache.payload);
    }

    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/dediche?select=id,nome,messaggio,created_at&order=created_at.desc&limit=100`,
      {
        method: "GET",
        headers: supabasePublicHeaders()
      }
    );

    const data = await readJsonResponse(response);

    if (!response.ok) {
      throw new Error(
        data.message || data.error || "Impossibile caricare le dediche."
      );
    }

    const payload = { success: true, released: true, dediche: data };
    dedicheCache.payload = payload;
    dedicheCache.expiresAt = Date.now() + 20000;
    res.set("Cache-Control", "no-store").json(payload);
  } catch (error) {
    handleError(res, error);
  }
});

// ======================================
// DEDICHE - INVIO PUBBLICO
// ======================================
app.post(
  "/api/dediche",
  checkDedicheLimit,
  async (req, res) => {
    try {
      requireDedicheConfig();

      const nome =
        typeof req.body.nome === "string"
          ? req.body.nome.trim()
          : "";

      const messaggio =
        typeof req.body.messaggio === "string"
          ? req.body.messaggio.trim()
          : "";

      if (nome.length < 1 || nome.length > 50) {
        throw new Error("Il nome deve contenere da 1 a 50 caratteri.");
      }

      if (messaggio.length < 1 || messaggio.length > 1000) {
        throw new Error("La dedica deve contenere da 1 a 1000 caratteri.");
      }

      const response = await fetch(
        `${SUPABASE_URL}/rest/v1/dediche?select=id,nome,messaggio,created_at`,
        {
          method: "POST",
          headers: supabasePublicHeaders({
            "Content-Type": "application/json",
            "Prefer": "return=representation"
          }),
          body: JSON.stringify({
            nome,
            messaggio
          })
        }
      );

      const data = await readJsonResponse(response);

      if (!response.ok) {
        throw new Error(
          data.message || data.error || "Impossibile salvare la dedica."
        );
      }

      dedicheCache.payload = null;
      dedicheCache.expiresAt = 0;
      res.json({
        success: true,
        message: "La tua dedica è stata custodita! Sarà visibile a mezzanotte. ❤️",
        dedica: data[0]
      });
    } catch (error) {
      handleError(res, error);
    }
  }
);


// ======================================
// GESTIONE DEDICHE - SOLO AMMINISTRATORE
// ======================================
app.get("/api/admin/dediche", requireAdmin, async (req, res) => {
  try {
    requireSupabaseConfig();
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/dediche?select=id,nome,messaggio,created_at&order=created_at.desc&limit=500`,
      { headers: supabaseHeaders() }
    );
    const data = await readJsonResponse(response);
    if (!response.ok) {
      throw new Error(data.message || data.error || "Impossibile caricare le dediche.");
    }
    res.json({ success: true, dediche: data });
  } catch (error) {
    handleError(res, error);
  }
});

app.delete("/api/admin/dediche/:id", requireAdmin, async (req, res) => {
  try {
    requireSupabaseConfig();
    const id = String(req.params.id || "").trim();
    if (!id || id.length > 128) {
      return res.status(400).json({ error: "Identificativo dedica non valido." });
    }
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/dediche?id=eq.${encodeURIComponent(id)}&select=id`,
      {
        method: "DELETE",
        headers: supabaseHeaders({ "Prefer": "return=representation" })
      }
    );
    const data = await readJsonResponse(response);
    if (!response.ok) {
      throw new Error(data.message || data.error || "Impossibile eliminare la dedica.");
    }
    dedicheCache.payload = null;
    dedicheCache.expiresAt = 0;
    if (!Array.isArray(data) || data.length === 0) {
      return res.status(404).json({ error: "Dedica non trovata." });
    }
    res.json({ success: true, deleted: data.length });
  } catch (error) {
    handleError(res, error);
  }
});

// ======================================
// NOTIFICHE PUSH PER LA MEZZANOTTE
// ======================================
app.get("/api/push/public-key", (req, res) => {
  res.json({
    enabled: Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY),
    publicKey: VAPID_PUBLIC_KEY || null
  });
});

// Controllo leggero: verifica che la tabella iscrizioni esista senza esporre dati.
app.get("/api/push/status", async (req, res) => {
  const configured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && SUPABASE_URL && SUPABASE_SECRET_KEY);
  if (!configured) {
    return res.json({ enabled: false, storageReady: false });
  }
  try {
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/push_subscriptions?select=id&limit=1`,
      { headers: supabaseHeaders() }
    );
    res.json({ enabled: true, storageReady: response.ok });
  } catch (_) {
    res.json({ enabled: true, storageReady: false });
  }
});

app.post("/api/push/subscribe", async (req, res) => {
  try {
    requireSupabaseConfig();
    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
      throw new Error("Le notifiche non sono ancora configurate.");
    }

    const subscription = req.body;
    if (
      !subscription ||
      typeof subscription.endpoint !== "string" ||
      !subscription.endpoint.startsWith("https://") ||
      subscription.endpoint.length > 2048 ||
      !subscription.keys ||
      typeof subscription.keys.p256dh !== "string" ||
      typeof subscription.keys.auth !== "string"
    ) {
      throw new Error("Registrazione notifiche non valida.");
    }

    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/push_subscriptions?on_conflict=endpoint`,
      {
        method: "POST",
        headers: supabaseHeaders({
          "Content-Type": "application/json",
          "Prefer": "resolution=merge-duplicates,return=minimal"
        }),
        body: JSON.stringify({
          endpoint: subscription.endpoint,
          subscription,
          notified_at: null
        })
      }
    );

    if (!response.ok) {
      const data = await readJsonResponse(response).catch(() => ({}));
      throw new Error(data.message || data.error || "Impossibile salvare l'iscrizione.");
    }

    res.json({ success: true, message: "Notifiche attivate su questo dispositivo." });
  } catch (error) {
    handleError(res, error);
  }
});

app.post("/api/push/notify-midnight", async (req, res) => {
  try {
    requireSupabaseConfig();
    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
      return res.json({ success: true, sent: 0, enabled: false });
    }
    if (Date.now() < MEZZANOTTE.getTime()) {
      return res.status(403).json({ error: "Le dediche non sono ancora state svelate." });
    }

    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/push_subscriptions?select=id,subscription&notified_at=is.null&limit=500`,
      { headers: supabaseHeaders() }
    );
    const subscriptions = await readJsonResponse(response);
    if (!response.ok) {
      throw new Error(subscriptions.message || subscriptions.error || "Impossibile leggere le iscrizioni.");
    }

    let sent = 0;
    for (const row of subscriptions) {
      // Prenota atomicamente l'invio: una sola richiesta può acquisire ogni iscrizione.
      const claimResponse = await fetch(
        `${SUPABASE_URL}/rest/v1/push_subscriptions?id=eq.${encodeURIComponent(row.id)}&notified_at=is.null&select=id`,
        {
          method: "PATCH",
          headers: supabaseHeaders({
            "Content-Type": "application/json",
            "Prefer": "return=representation"
          }),
          body: JSON.stringify({ notified_at: new Date().toISOString() })
        }
      );
      const claimed = await claimResponse.json().catch(() => []);
      if (!claimResponse.ok) {
        throw new Error("Impossibile riservare l'invio della notifica.");
      }
      if (!Array.isArray(claimed) || claimed.length === 0) continue;

      try {
        await webpush.sendNotification(
          row.subscription,
          JSON.stringify({
            title: "È mezzanotte! ❤️",
            body: "Torna sul sito e scopri tutti i messaggi lasciati per Sofia e per te.",
            url: "/#guestbook"
          })
        );
        sent++;
      } catch (pushError) {
        if (pushError.statusCode === 404 || pushError.statusCode === 410) {
          await fetch(
            `${SUPABASE_URL}/rest/v1/push_subscriptions?id=eq.${encodeURIComponent(row.id)}`,
            { method: "DELETE", headers: supabaseHeaders() }
          );
          continue;
        }
        console.error("Invio push non riuscito:", pushError.message);
        // Consente un nuovo tentativo dopo un errore temporaneo del provider.
        await fetch(
          `${SUPABASE_URL}/rest/v1/push_subscriptions?id=eq.${encodeURIComponent(row.id)}`,
          {
            method: "PATCH",
            headers: supabaseHeaders({
              "Content-Type": "application/json",
              "Prefer": "return=minimal"
            }),
            body: JSON.stringify({ notified_at: null })
          }
        );
      }
    }

    res.json({ success: true, sent, enabled: true });
  } catch (error) {
    handleError(res, error);
  }
});

// RINNOVO TOKEN SPOTIFY
async function refreshAccessToken() {
  if (spotifyRefreshPromise) return spotifyRefreshPromise;

  spotifyRefreshPromise = (async () => {
    requireSpotifyConfig();

    if (!spotifyTokens.refreshToken) {
      throw new Error("Devi collegare prima Spotify.");
    }

    const credentials = Buffer.from(
      `${CLIENT_ID}:${CLIENT_SECRET}`
    ).toString("base64");

    const response = await fetch(
      "https://accounts.spotify.com/api/token",
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: spotifyTokens.refreshToken
        })
      }
    );

    const data = await readJsonResponse(response);

    if (!response.ok || !data.access_token) {
      throw new Error(
        data.error_description || "Errore rinnovo Spotify."
      );
    }

    spotifyTokens.accessToken = data.access_token;
    spotifyTokens.expiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;

    if (data.refresh_token) {
      spotifyTokens.refreshToken = data.refresh_token;
    }

    try {
      await saveSpotifyTokens();
    } catch (error) {
      console.error("Aggiornamento token Spotify persistente non riuscito:", error.message);
    }
  })();

  try {
    await spotifyRefreshPromise;
  } finally {
    spotifyRefreshPromise = null;
  }
}

async function getAccessToken() {
  await loadSpotifyTokens();

  if (!spotifyTokens.accessToken && !spotifyTokens.refreshToken) {
    throw new Error("Collega prima il tuo account Spotify.");
  }

  if (!spotifyTokens.accessToken || Date.now() >= spotifyTokens.expiresAt - 60000) {
    await refreshAccessToken();
  }

  return spotifyTokens.accessToken;
}

async function spotifyRequest(url, options = {}, retryAuth = true) {
  const token = await getAccessToken();
  const response = await fetch(
    `https://api.spotify.com/v1${url}`,
    {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...options.headers
      }
    }
  );

  if (response.status === 204) return {};

  const raw = await response.text();
  let data = {};
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch (_) {
      data = {};
    }
  }

  if (response.status === 401 && retryAuth && spotifyTokens.refreshToken) {
    await refreshAccessToken();
    return spotifyRequest(url, options, false);
  }

  if (!response.ok) {
    let message = data.error?.message || "";
    if (response.status === 401) {
      message = "La sessione Spotify è scaduta. Ricollega Spotify dall'area amministratore.";
    } else if (response.status === 403 && url.startsWith("/me/playlists")) {
      message = "Spotify non ha autorizzato l'accesso alle playlist. Premi «Collega Spotify» e approva il permesso per leggere le tue playlist.";
    } else if (response.status === 403) {
      message = "Spotify ha rifiutato il comando. Verifica che l'account sia Premium e che il dispositivo selezionato supporti la riproduzione.";
    } else if (response.status === 404) {
      message = "Non trovo un dispositivo Spotify attivo. Apri Spotify sul dispositivo e avvia la riproduzione, poi riprova.";
    } else if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After");
      message = "Spotify sta ricevendo troppe richieste. Attendi " + (retryAfter ? retryAfter + " secondi" : "qualche secondo") + " e riprova.";
    } else if (!message) {
      message = "Spotify non ha completato la richiesta (errore " + response.status + "). Riprova tra poco.";
    }
    const error = new Error(message);
    error.statusCode = response.status;
    throw error;
  }

  return data;
}

// RICERCA BRANI SPOTIFY - SOLO AMMINISTRATORE
app.get("/api/spotify/search", requireAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (!q) return res.json({ tracks: [] });
    if (q.length > 120) throw new Error("Ricerca troppo lunga.");
    const data = await spotifyRequest("/search?type=track&limit=8&q=" + encodeURIComponent(q));
    const tracks = (data.tracks?.items || []).map(track => ({
      uri: track.uri,
      name: track.name,
      artist: (track.artists || []).map(artist => artist.name).join(", "),
      cover: track.album?.images?.[1]?.url || track.album?.images?.[0]?.url || ""
    }));
    res.json({ tracks });
  } catch (error) {
    handleError(res, error);
  }
});

// PLAYLIST DELL'ACCOUNT SPOTIFY - SOLO AMMINISTRATORE
app.get("/api/spotify/playlists", requireAdmin, async (req, res) => {
  try {
    const data = await spotifyRequest("/me/playlists?limit=50");
    const playlists = (data.items || []).map(playlist => ({
      id: playlist.id,
      uri: playlist.uri,
      name: playlist.name,
      description: playlist.description || "",
      cover: playlist.images?.[0]?.url || "",
      tracksTotal: playlist.items?.total ?? playlist.tracks?.total ?? 0,
      owner: playlist.owner?.display_name || ""
    }));
    res.set("Cache-Control", "no-store").json({ playlists });
  } catch (error) {
    handleError(res, error);
  }
});


 // CODA SPOTIFY: LETTURA E AGGIUNTA BRANI - SOLO AMMINISTRATORE
app.get("/api/spotify/queue", requireAdmin, async (req, res) => {
  try {
    const data = await spotifyRequest("/me/player/queue");
    const mapTrack = track => ({ uri: track.uri, name: track.name, artist: (track.artists || []).map(a => a.name).join(", "), cover: track.album?.images?.[1]?.url || track.album?.images?.[0]?.url || "" });
    res.set("Cache-Control", "no-store").json({ current: data.currently_playing ? mapTrack(data.currently_playing) : null, queue: (data.queue || []).slice(0, 30).map(mapTrack) });
  } catch (error) { handleError(res, error); }
});
app.post("/api/spotify/queue", requireAdmin, async (req, res) => {
  try {
    const { deviceId, uri } = req.body;
    if (!deviceId) throw new Error("Seleziona prima un dispositivo Spotify.");
    if (typeof uri !== "string" || !/^spotify:track:[A-Za-z0-9]+$/.test(uri)) throw new Error("Brano Spotify non valido.");
    await spotifyRequest("/me/player/queue?uri=" + encodeURIComponent(uri) + "&device_id=" + encodeURIComponent(deviceId), { method: "POST" });
    res.json({ success: true });
  } catch (error) { handleError(res, error); }
});
app.post("/api/spotify/shuffle", requireAdmin, async (req, res) => {
  try {
    const { deviceId, state } = req.body;
    if (!deviceId || typeof state !== "boolean") throw new Error("Dispositivo o stato shuffle non valido.");
    await spotifyRequest("/me/player/shuffle?state=" + state + "&device_id=" + encodeURIComponent(deviceId), { method: "PUT" });
    invalidatePublicSpotifyCache();
    res.json({ success: true, shuffle: state });
  } catch (error) { handleError(res, error); }
});
app.post("/api/spotify/repeat", requireAdmin, async (req, res) => {
  try {
    const { deviceId, state } = req.body;
    if (!deviceId || !["off", "track", "context"].includes(state)) throw new Error("Dispositivo o modalità ripetizione non valida.");
    await spotifyRequest("/me/player/repeat?state=" + encodeURIComponent(state) + "&device_id=" + encodeURIComponent(deviceId), { method: "PUT" });
    invalidatePublicSpotifyCache();
    res.json({ success: true, repeat: state });
  } catch (error) { handleError(res, error); }
});

// AVVIA UNA PLAYLIST SUL DISPOSITIVO SELEZIONATO - SOLO AMMINISTRATORE
app.post("/api/spotify/play-playlist", requireAdmin, async (req, res) => {
  try {
    const { deviceId, uri } = req.body;
    if (!deviceId) throw new Error("Seleziona prima un dispositivo Spotify.");
    if (typeof uri !== "string" || !/^spotify:playlist:[A-Za-z0-9]+$/.test(uri)) {
      throw new Error("Playlist Spotify non valida.");
    }
    await spotifyRequest("/me/player/play?device_id=" + encodeURIComponent(deviceId), {
      method: "PUT",
      body: JSON.stringify({ context_uri: uri })
    });
    invalidatePublicSpotifyCache();
    res.json({ success: true });
  } catch (error) {
    handleError(res, error);
  }
});

// AVVIA UN BRANO SCELTO DALLA RICERCA - SOLO AMMINISTRATORE
app.post("/api/spotify/play-track", requireAdmin, async (req, res) => {
  try {
    const { deviceId, uri } = req.body;
    if (!deviceId) throw new Error("Seleziona un dispositivo Spotify.");
    if (typeof uri !== "string" || !/^spotify:track:[A-Za-z0-9]+$/.test(uri)) {
      throw new Error("Brano Spotify non valido.");
    }
    await spotifyRequest("/me/player/play?device_id=" + encodeURIComponent(deviceId), {
      method: "PUT",
      body: JSON.stringify({ uris: [uri] })
    });
    invalidatePublicSpotifyCache();
    res.json({ success: true });
  } catch (error) {
    handleError(res, error);
  }
});

// ACCESSO AMMINISTRATORE
app.post("/api/admin/login", (req, res) => {
  try {
    if (!ADMIN_PASSWORD) {
      throw new Error("Password amministratore non configurata su Render.");
    }

    const password = req.body.password;

    if (typeof password !== "string") {
      return res.status(401).json({
        error: "Password non corretta."
      });
    }

    const supplied = Buffer.from(password);
    const expected = Buffer.from(ADMIN_PASSWORD);

    if (
      supplied.length !== expected.length ||
      !crypto.timingSafeEqual(supplied, expected)
    ) {
      return res.status(401).json({
        error: "Password non corretta."
      });
    }

    const session = crypto.randomBytes(32).toString("hex");

    adminSessions.set(
      session,
      Date.now() + 12 * 60 * 60 * 1000
    );

    res.setHeader(
      "Set-Cookie",
      `admin_session=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`
    );

    res.json({ success: true });
  } catch (error) {
    handleError(res, error);
  }
});

// VERIFICA AMMINISTRATORE
app.get("/api/admin/status", (req, res) => {
  res.json({
    authenticated: Boolean(getSession(req))
  });
});

// USCITA AMMINISTRATORE
app.post("/api/admin/logout", (req, res) => {
  const session = getSession(req);

  if (session) adminSessions.delete(session);

  res.setHeader(
    "Set-Cookie",
    "admin_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"
  );

  res.json({ success: true });
});

// LOGIN SPOTIFY
app.get("/login", (req, res) => {
  try {
    requireSpotifyConfig();

    const state = crypto.randomBytes(16).toString("hex");
    const now = Date.now();
    if (loginStates.size > 100) {
      for (const [savedState, expiresAt] of loginStates) {
        if (expiresAt < now) loginStates.delete(savedState);
      }
    }
    loginStates.set(state, now + 10 * 60 * 1000);

    const params = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      scope: SCOPES,
      redirect_uri: REDIRECT_URI,
      state
    });

    res.redirect(
      `https://accounts.spotify.com/authorize?${params.toString()}`
    );
  } catch (error) {
    handleError(res, error);
  }
});

// RITORNO DA SPOTIFY
app.get("/auth/callback", async (req, res) => {
  try {
    requireSpotifyConfig();

    const { code, state, error } = req.query;

    if (error) {
      throw new Error("Autorizzazione Spotify annullata.");
    }

    const stateExpiresAt = state ? loginStates.get(state) : 0;
    if (!stateExpiresAt || stateExpiresAt < Date.now()) {
      if (state) loginStates.delete(state);
      throw new Error("Richiesta di accesso non valida o scaduta. Riprova a collegare Spotify.");
    }

    loginStates.delete(state);

    const credentials = Buffer.from(
      `${CLIENT_ID}:${CLIENT_SECRET}`
    ).toString("base64");

    const response = await fetch(
      "https://accounts.spotify.com/api/token",
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI
        })
      }
    );

    const data = await readJsonResponse(response);

    if (!response.ok || !data.access_token || !data.refresh_token) {
      throw new Error(
        data.error_description || "Accesso Spotify non riuscito."
      );
    }

    spotifyTokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000
    };
    spotifyTokensLoaded = true;

    try {
      await saveSpotifyTokens();
    } catch (saveError) {
      console.error("Token Spotify non salvati in modo persistente:", saveError.message);
    }

    res.redirect("/");
  } catch (error) {
    handleError(res, error);
  }
});

// STATO SPOTIFY
app.get("/api/spotify/status", async (req, res) => {
  await loadSpotifyTokens();
  res.set("Cache-Control", "no-store").json({
    connected: Boolean(spotifyTokens.accessToken || spotifyTokens.refreshToken),
    persistent: spotifyPersistenceAvailable === true
  });
});

// DISPOSITIVI VISIBILI A TUTTI
app.get("/api/spotify/devices", requireAdmin, async (req, res) => {
  try {
    const data = await spotifyRequest("/me/player/devices");
    res.json(data);
  } catch (error) {
    handleError(res, error);
  }
});

// CANZONE ATTUALE VISIBILE A TUTTI
app.get("/api/spotify/current", async (req, res) => {
  try {
    if (publicSpotifyCache.payload && Date.now() < publicSpotifyCache.expiresAt) {
      return res.set("Cache-Control", "no-store").json(publicSpotifyCache.payload);
    }

    if (!publicSpotifyPending) {
      publicSpotifyPending = (async () => {
        const data = await spotifyRequest("/me/player");
        const payload = !data.item ? {
          playing: false,
          title: "Nessuna canzone in riproduzione",
          artist: "",
          cover: null,
          progress_ms: 0,
          duration_ms: 0,
          device_name: null,
          shuffle_state: false,
          repeat_state: "off"
        } : {
          playing: data.is_playing,
          title: data.item.name,
          artist: data.item.artists.map(a => a.name).join(", "),
          cover: data.item.album.images?.[0]?.url || null,
          progress_ms: data.progress_ms || 0,
          duration_ms: data.item.duration_ms || 0,
          device_name: data.device?.name || null,
          shuffle_state: Boolean(data.shuffle_state),
          repeat_state: data.repeat_state || "off"
        };
        publicSpotifyCache.payload = payload;
        publicSpotifyCache.expiresAt = Date.now() + 5000;
        return payload;
      })();
    }

    const payload = await publicSpotifyPending;
    res.set("Cache-Control", "no-store").json(payload);
  } catch (error) {
    handleError(res, error);
  } finally {
    publicSpotifyPending = null;
  }
});

// PLAY SOLO AMMINISTRATORE
app.post("/api/spotify/play", requireAdmin, async (req, res) => {
  try {
    const deviceId = req.body.deviceId;

    if (!deviceId) throw new Error("Seleziona un dispositivo.");

    await spotifyRequest(
      `/me/player/play?device_id=${encodeURIComponent(deviceId)}`,
      {
        method: "PUT",
        body: JSON.stringify({})
      }
    );

    invalidatePublicSpotifyCache();
    res.json({ success: true });
  } catch (error) {
    handleError(res, error);
  }
});

// BRANO SUCCESSIVO SOLO AMMINISTRATORE
app.post("/api/spotify/next", requireAdmin, async (req, res) => {
  try {
    const deviceId = req.body.deviceId;
    if (!deviceId) throw new Error("Seleziona un dispositivo.");
    await spotifyRequest(
      `/me/player/next?device_id=${encodeURIComponent(deviceId)}`,
      { method: "POST" }
    );
    invalidatePublicSpotifyCache();
    res.json({ success: true });
  } catch (error) {
    handleError(res, error);
  }
});

// BRANO PRECEDENTE SOLO AMMINISTRATORE
app.post("/api/spotify/previous", requireAdmin, async (req, res) => {
  try {
    const deviceId = req.body.deviceId;
    if (!deviceId) throw new Error("Seleziona un dispositivo.");
    await spotifyRequest(
      `/me/player/previous?device_id=${encodeURIComponent(deviceId)}`,
      { method: "POST" }
    );
    invalidatePublicSpotifyCache();
    res.json({ success: true });
  } catch (error) {
    handleError(res, error);
  }
});

// PAUSA SOLO AMMINISTRATORE
app.post("/api/spotify/pause", requireAdmin, async (req, res) => {
  try {
    const deviceId = req.body.deviceId;

    if (!deviceId) throw new Error("Seleziona un dispositivo.");

    await spotifyRequest(
      `/me/player/pause?device_id=${encodeURIComponent(deviceId)}`,
      { method: "PUT" }
    );

    invalidatePublicSpotifyCache();
    res.json({ success: true });
  } catch (error) {
    handleError(res, error);
  }
});

// VOLUME SOLO AMMINISTRATORE
app.post("/api/spotify/volume", requireAdmin, async (req, res) => {
  try {
    const volume = Number(req.body.volume);
    const deviceId = req.body.deviceId;

    if (!deviceId) throw new Error("Seleziona un dispositivo.");

    if (!Number.isInteger(volume) || volume < 0 || volume > 100) {
      throw new Error("Volume non valido.");
    }

    await spotifyRequest(
      `/me/player/volume?volume_percent=${volume}&device_id=${encodeURIComponent(deviceId)}`,
      { method: "PUT" }
    );

    res.json({ success: true });
  } catch (error) {
    handleError(res, error);
  }
});

// GESTIONE ERRORI CARICAMENTO FOTO
app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: "La foto supera il limite di 10 MB."
      });
    }
  }

  if (error) {
    return res.status(400).json({
      error: error.message || "Errore durante il caricamento."
    });
  }

  next();
});

// AVVIO SERVER
app.listen(PORT, "0.0.0.0", () => {
  console.log(`I 18 anni di Sofia avviato sulla porta ${PORT}`);
});
