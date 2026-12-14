import { buildPushPayload } from "@block65/webcrypto-web-push";

const APP_ORIGIN = "https://jannieweb.github.io";
const APP_URL = "https://jannieweb.github.io/LunchboxFix/";
const DEFAULT_TIMEZONE = "Europe/Nicosia";
const REMINDER_GRACE_MINUTES = 5;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": APP_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store"
    }
  });
}

function validTime(value) {
  return typeof value === "string" &&
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function decodeBase64Url(value) {
  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  return Uint8Array.from(
    atob(base64 + "=".repeat((4 - base64.length % 4) % 4)),
    c => c.charCodeAt(0)
  );
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function validateVapid(env) {
  if (
    !env.VAPID_PUBLIC_KEY ||
    !env.VAPID_PRIVATE_KEY ||
    !env.VAPID_SUBJECT
  ) {
    throw new Error("VAPID secrets are missing");
  }

  const publicBytes = decodeBase64Url(env.VAPID_PUBLIC_KEY);
  const privateBytes = decodeBase64Url(env.VAPID_PRIVATE_KEY);

  if (publicBytes.length !== 65 || publicBytes[0] !== 4) {
    throw new Error("Invalid VAPID public key");
  }

  if (privateBytes.length !== 32) {
    throw new Error("Invalid VAPID private key");
  }

  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: encodeBase64Url(publicBytes.slice(1, 33)),
    y: encodeBase64Url(publicBytes.slice(33, 65)),
    d: encodeBase64Url(privateBytes),
    ext: true,
    key_ops: ["sign"]
  };

  return crypto.subtle.importKey(
    "jwk",
    jwk,
    {
      name: "ECDSA",
      namedCurve: "P-256"
    },
    false,
    ["sign"]
  );
}

function getLocalTime(timezone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23"
  }).formatToParts(new Date());

  const get = type =>
    parts.find(p => p.type === type)?.value;

  const weekdays = {
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
    Sun: 7
  };

  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${get("hour")}:${get("minute")}`,
    day: weekdays[get("weekday")]
  };
}

function isDue(target, current) {
  if (!validTime(target) || !validTime(current)) {
    return false;
  }

  const [th, tm] = target.split(":").map(Number);
  const [ch, cm] = current.split(":").map(Number);

  const difference = ch * 60 + cm - (th * 60 + tm);

  return difference >= 0 &&
    difference <= REMINDER_GRACE_MINUTES;
}

async function sendPush(subscription, env, title, body) {
  await validateVapid(env);

  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY
  };

  const payload = JSON.stringify({
    title,
    body,
    url: APP_URL
  });

  const request = await buildPushPayload(
    { data: payload },
    subscription,
    vapid
  );

  return fetch(subscription.endpoint, request);
}

async function removeSubscription(env, endpoint) {
  await env.DB.prepare(
    "DELETE FROM reminder_preferences WHERE endpoint = ?"
  ).bind(endpoint).run();

  await env.DB.prepare(
    "DELETE FROM push_subscriptions WHERE endpoint = ?"
  ).bind(endpoint).run();
}

async function sendReminder(env, row, type, local) {
  const morning = type === "morning";

  const enabled = morning
    ? row.morning_enabled
    : row.evening_enabled;

  const targetTime = morning
    ? row.morning_time
    : row.evening_time;

  const lastSent = morning
    ? row.last_morning_sent
    : row.last_evening_sent;

  if (
    Number(enabled) !== 1 ||
    !isDue(targetTime, local.time) ||
    lastSent === local.date
  ) {
    return;
  }

  let subscription;

  try {
    subscription = JSON.parse(row.subscription_json);
  } catch {
    await removeSubscription(env, row.endpoint);
    return;
  }

  if (
    !subscription.endpoint ||
    !subscription.keys?.p256dh ||
    !subscription.keys?.auth
  ) {
    await removeSubscription(env, row.endpoint);
    return;
  }

  const title = "Lunchbox Fix";

  const body = morning
    ? "Не забудь взять ланч-бокс с собой!"
    : "Пора подготовить ланч-бокс на завтра!";

  const response = await sendPush(
    subscription,
    env,
    title,
    body
  );

  if (response.status === 404 || response.status === 410) {
    await removeSubscription(env, row.endpoint);
    return;
  }

  if (!response.ok) {
    throw new Error(
      `Push service error: ${response.status}`
    );
  }

  const column = morning
    ? "last_morning_sent"
    : "last_evening_sent";

  await env.DB.prepare(
    `UPDATE reminder_preferences
     SET ${column} = ?
     WHERE endpoint = ?`
  ).bind(local.date, row.endpoint).run();
}

async function sendScheduledReminders(env) {
  console.log("CRON STARTED");

  const result = await env.DB.prepare(`
    SELECT
      r.endpoint,
      r.morning_enabled,
      r.morning_time,
      r.evening_enabled,
      r.evening_time,
      r.days,
      r.timezone,
      r.last_morning_sent,
      r.last_evening_sent,
      p.subscription_json
    FROM reminder_preferences r
    INNER JOIN push_subscriptions p
      ON p.endpoint = r.endpoint
  `).all();

  console.log(
    "SUBSCRIPTIONS FOUND:",
    result.results?.length || 0
  );

  for (const row of result.results || []) {
    try {
      const timezone = row.timezone || DEFAULT_TIMEZONE;
      const local = getLocalTime(timezone);

      const days = JSON.parse(row.days || "[]");

      if (!Array.isArray(days) || !days.includes(local.day)) {
        continue;
      }

      await sendReminder(env, row, "morning", local);
      await sendReminder(env, row, "evening", local);

    } catch (error) {
      console.error(
        "Reminder failed:",
        error?.message || error
      );
    }
  }

  console.log("CRON FINISHED");
}

async function handleSubscribe(request, env) {
  const subscription = await request.json();

  if (
    !subscription.endpoint ||
    !subscription.keys?.p256dh ||
    !subscription.keys?.auth
  ) {
    return json({
      success: false,
      error: "Invalid subscription"
    }, 400);
  }

  await env.DB.prepare(`
    INSERT INTO push_subscriptions (
      id,
      endpoint,
      subscription_json
    )
    VALUES (?, ?, ?)
    ON CONFLICT(endpoint)
    DO UPDATE SET
      subscription_json = excluded.subscription_json
  `).bind(
    crypto.randomUUID(),
    subscription.endpoint,
    JSON.stringify(subscription)
  ).run();

  return json({ success: true });
}

async function handleSettings(request, env) {
  const settings = await request.json();

  if (
    !settings.endpoint ||
    !validTime(settings.morningTime) ||
    !validTime(settings.eveningTime) ||
    typeof settings.morningEnabled !== "boolean" ||
    typeof settings.eveningEnabled !== "boolean" ||
    !Array.isArray(settings.days)
  ) {
    return json({
      success: false,
      error: "Invalid settings"
    }, 400);
  }

  const days = settings.days;

  if (
    days.some(day =>
      !Number.isInteger(day) || day < 1 || day > 7
    )
  ) {
    return json({
      success: false,
      error: "Invalid weekdays"
    }, 400);
  }

  const timezone = settings.timezone || DEFAULT_TIMEZONE;

  try {
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone
    });
  } catch {
    return json({
      success: false,
      error: "Invalid timezone"
    }, 400);
  }

  const registered = await env.DB.prepare(
    "SELECT endpoint FROM push_subscriptions WHERE endpoint = ?"
  ).bind(settings.endpoint).first();

  if (!registered) {
    return json({
      success: false,
      error: "Device is not registered"
    }, 404);
  }

  await env.DB.prepare(`
    INSERT INTO reminder_preferences (
      endpoint,
      morning_enabled,
      morning_time,
      evening_enabled,
      evening_time,
      days,
      timezone
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(endpoint)
    DO UPDATE SET
      morning_enabled = excluded.morning_enabled,
      morning_time = excluded.morning_time,
      evening_enabled = excluded.evening_enabled,
      evening_time = excluded.evening_time,
      days = excluded.days,
      timezone = excluded.timezone
  `).bind(
    settings.endpoint,
    settings.morningEnabled ? 1 : 0,
    settings.morningTime,
    settings.eveningEnabled ? 1 : 0,
    settings.eveningTime,
    JSON.stringify(days),
    timezone
  ).run();

  return json({ success: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return json({ success: true });
    }

    const origin = request.headers.get("Origin");

    if (origin && origin !== APP_ORIGIN) {
      return json({
        success: false,
        error: "Origin not allowed"
      }, 403);
    }

    try {
      if (
        request.method === "GET" &&
        url.pathname === "/health"
      ) {
        const database = await env.DB.prepare(
          "SELECT 1 AS test"
        ).first();

        await validateVapid(env);

        return json({
          success: true,
          database: database ? "connected" : "error",
          vapid: "valid"
        });
      }

      if (
        request.method === "POST" &&
        url.pathname === "/subscribe"
      ) {
        return await handleSubscribe(request, env);
      }

      if (
        request.method === "POST" &&
        url.pathname === "/settings"
      ) {
        return await handleSettings(request, env);
      }

      return json({
        success: false,
        error: "Not found"
      }, 404);

    } catch (error) {
      console.error(
        "Worker error:",
        error?.stack || error?.message || error
      );

      return json({
        success: false,
        error: error?.message || "Internal server error"
      }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    console.log(
      "CRON:",
      controller.cron,
      new Date().toISOString()
    );

    ctx.waitUntil(
      sendScheduledReminders(env)
    );
  }
};
