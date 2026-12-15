
const express = require("express");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static("public"));
app.use(express.json());

const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const REDIRECT_URI = "https://festa-audio.onrender.com/auth/callback";

const sessions = new Map();

app.use((req, res, next) => {
  let sid = req.headers.cookie
    ?.split("; ")
    .find(c => c.startsWith("festa_sid="))
    ?.split("=")[1];

  if (!sid || !sessions.has(sid)) {
    sid = crypto.randomBytes(32).toString("hex");
    sessions.set(sid, {});
    res.setHeader("Set-Cookie",
      `festa_sid=${sid}; HttpOnly; Secure; SameSite=Lax; Path=/`);
  }

  req.session = sessions.get(sid);
  next();
});

const scopes = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-private"
].join(" ");

async function spotifyRequest(req, endpoint, options = {}) {
  const s = req.session;

  if (!s.accessToken) throw new Error("Collega prima Spotify.");

  if (s.expiresAt < Date.now()) {
    const response = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        Authorization: "Basic " +
          Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: s.refreshToken
      })
    });

    const data = await response.json();
    if (!response.ok) throw new Error("Errore rinnovo Spotify.");

    s.accessToken = data.access_token;
    s.expiresAt = Date.now() + data.expires_in * 1000;
  }

  const response = await fetch("https://api.spotify.com/v1" + endpoint, {
    ...options,
    headers: {
      Authorization: `Bearer ${s.accessToken}`,
      "Content-Type": "application/json",
      ...options.headers
    }
  });

  if (response.status === 204) return {};
  if (!response.ok) throw new Error(await response.text());

  return response.json();
}

app.get("/auth/login", (req, res) => {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    return res.status(500).send("Credenziali Spotify mancanti.");
  }

  const state = crypto.randomBytes(16).toString("hex");
  req.session.state = state;

  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    scope: scopes,
    redirect_uri: REDIRECT_URI,
    state
  });

  res.redirect("https://accounts.spotify.com/authorize?" + params);
});

app.get("/auth/callback", async (req, res) => {
  try {
    const { code, state, error } = req.query;

    if (error) return res.status(400).send("Accesso annullato.");
    if (!state || state !== req.session.state) {
      return res.status(400).send("Richiesta non valida.");
    }

    delete req.session.state;

    const response = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        Authorization: "Basic " +
          Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI
      })
    });

    const data = await response.json();
    if (!response.ok) throw new Error("Collegamento Spotify fallito.");

    req.session.accessToken = data.access_token;
    req.session.refreshToken = data.refresh_token;
    req.session.expiresAt = Date.now() + data.expires_in * 1000;

    res.redirect("/");
  } catch (error) {
    res.status(500).send(error.message);
  }
});

app.get("/api/spotify/status", (req, res) => {
  res.json({ connected: !!req.session.accessToken });
});

app.get("/api/spotify/devices", async (req, res) => {
  try {
    res.json(await spotifyRequest(req, "/me/player/devices"));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});


app.post("/api/spotify/play", async (req, res) => {
  try {
    const deviceId = req.body.deviceId;
    if (!deviceId) throw new Error("Seleziona un dispositivo.");

    await spotifyRequest(
      req,
      "/me/player/play?device_id=" + encodeURIComponent(deviceId),
      { method: "PUT" }
    );

    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/spotify/pause", async (req, res) => {
  try {
    const deviceId = req.body.deviceId;
    if (!deviceId) throw new Error("Seleziona un dispositivo.");

    await spotifyRequest(
      req,
      "/me/player/pause?device_id=" + encodeURIComponent(deviceId),
      { method: "PUT" }
    );

    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/spotify/volume", async (req, res) => {
  try {
    const volume = Number(req.body.volume);
    const deviceId = req.body.deviceId;

    if (!deviceId) throw new Error("Seleziona un dispositivo.");
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) {
      throw new Error("Volume non valido.");
    }

    await spotifyRequest(
      req,
      `/me/player/volume?volume_percent=${volume}&device_id=${encodeURIComponent(deviceId)}`,
      { method: "PUT" }
    );

    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

    );

    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Festa Audio avviato sulla porta ${PORT}`);
});

