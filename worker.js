import { buildPushPayload } from "@block65/webcrypto-web-push";
import { buildPushPayload } from "@block65/webcrypto-web-push";
 
const APP_ORIGIN = "https://jannieweb.github.io";
const APP_URL = "https://jannieweb.github.io/LunchboxFix/";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": APP_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store"
    }
  });
}

function validTime(value) {
  return typeof value === "string" &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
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

  const get = name =>
    parts.find(part => part.type === name)?.value;

  const weekdayMap = {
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
    day: weekdayMap[get("weekday")]
  };
}

function validSubscription(subscription) {
  return Boolean(
    subscription &&
    typeof subscription.endpoint === "string" &&
    subscription.endpoint.startsWith("https://") &&
    subscription.keys &&
    typeof subscription.keys.p256dh === "string" &&
    typeof subscription.keys.auth === "string"
  );
}

async function sendPush(subscription, env, title, body) {
  if (!env.VAPID_SUBJECT ||
      !env.VAPID_PUBLIC_KEY ||
      !env.VAPID_PRIVATE_KEY) {
    throw new Error("VAPID configuration is incomplete");
  }

  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY
  };

  const payload = await buildPushPayload(
    {
      data: JSON.stringify({
        title,
        body,
        url: APP_URL
      }),
      options: {
        ttl: 300
      }
    },
    subscription,
    vapid
  );

  return fetch(subscription.endpoint, payload);
}

async function deleteSubscription(env, endpoint) {
  await env.DB.prepare(
    "DELETE FROM reminder_preferences WHERE endpoint = ?"
  ).bind(endpoint).run();

  await env.DB.prepare(
    "DELETE FROM push_subscriptions WHERE endpoint = ?"
  ).bind(endpoint).run();
}

async function sendOneReminder(env, row, type, local) {
  const isMorning = type === "morning";

  const enabled = isMorning
    ? row.morning_enabled
    : row.evening_enabled;

  const scheduledTime = isMorning
    ? row.morning_time
    : row.evening_time;

  const lastSent = isMorning
    ? row.last_morning_sent
    : row.last_evening_sent;

  if (enabled !== 1 ||
      scheduledTime !== local.time ||
      lastSent === local.date) {
    return;
  }

  const subscription = JSON.parse(row.subscription_json);

  if (!validSubscription(subscription)) {
    await deleteSubscription(env, row.endpoint);
    return;
  }

  const title = "Lunchbox Fix";

  const body = isMorning
    ? "Не забудь взять ланч-бокс с собой!"
    : "Пора подготовить ланч-бокс на завтра!";

  const response = await sendPush(
    subscription,
    env,
    title,
    body
  );

  if (response.status === 404 || response.status === 410) {
    await deleteSubscription(env, row.endpoint);
    return;
  }

  if (!response.ok) {
    const details = await response.text().catch(() => "");
    throw new Error(
      `Push service returned ${response.status}: ${details}`
    );
  }

  const column = isMorning
    ? "last_morning_sent"
    : "last_evening_sent";

  await env.DB.prepare(`
    UPDATE reminder_preferences
    SET ${column} = ?
    WHERE endpoint = ?
  `).bind(local.date, row.endpoint).run();
}

async function sendScheduledReminders(env) {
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

  for (const row of result.results || []) {
    try {
      const timezone = row.timezone || "Europe/Nicosia";
      const local = getLocalTime(timezone);

      const days = JSON.parse(row.days || "[]");

      if (!Array.isArray(days) ||
          !days.includes(local.day)) {
        continue;
      }

      await sendOneReminder(
        env,
        row,
        "morning",
        local
      );

      await sendOneReminder(
        env,
        row,
        "evening",
        local
      );

    } catch (error) {
      console.error(
        "Reminder failed for endpoint:",
        row.endpoint,
        error.message
      );
    }
  }
}

async function handleSubscribe(request, env) {
  const subscription = await request.json();

  if (!validSubscription(subscription)) {
    return json({
      success: false,
      error: "Invalid push subscription"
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

  if (!settings.endpoint ||
      typeof settings.endpoint !== "string" ||
      !settings.endpoint.startsWith("https://")) {
    return json({
      success: false,
      error: "Invalid subscription endpoint"
    }, 400);
  }

  if (!validTime(settings.morningTime) ||
      !validTime(settings.eveningTime)) {
    return json({
      success: false,
      error: "Invalid reminder time"
    }, 400);
  }

  if (typeof settings.morningEnabled !== "boolean" ||
      typeof settings.eveningEnabled !== "boolean") {
    return json({
      success: false,
      error: "Invalid reminder settings"
    }, 400);
  }

  if (!Array.isArray(settings.days) ||
      settings.days.some(day =>
        !Number.isInteger(day) ||
        day < 1 ||
        day > 7
      )) {
    return json({
      success: false,
      error: "Invalid weekdays"
    }, 400);
  }

  const timezone =
    settings.timezone || "Europe/Nicosia";

  try {
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone
    }).format(new Date());
  } catch {
    return json({
      success: false,
      error: "Invalid timezone"
    }, 400);
  }

  const registered = await env.DB.prepare(`
    SELECT endpoint
    FROM push_subscriptions
    WHERE endpoint = ?
  `).bind(settings.endpoint).first();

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
    JSON.stringify(settings.days),
    timezone
  ).run();

  return json({ success: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.headers.get("Origin") &&
        request.headers.get("Origin") !== APP_ORIGIN) {
      return json({
        success: false,
        error: "Origin not allowed"
      }, 403);
    }

    if (request.method === "OPTIONS") {
      return json({});
    }

    try {
      if (request.method === "GET" &&
          url.pathname === "/health") {
        const result = await env.DB.prepare(
          "SELECT 1 AS connection_test"
        ).first();

        return json({
          success: true,
          app: "Lunchbox Fix",
          database: result ? "connected" : "error"
        });
      }

      if (request.method === "POST" &&
          url.pathname === "/subscribe") {
        return await handleSubscribe(request, env);
      }

      if (request.method === "POST" &&
          url.pathname === "/settings") {
        return await handleSettings(request, env);
      }

      return json({
        success: false,
        error: "Not found"
      }, 404);

    } catch (error) {
      console.error("Worker error:", error);

      return json({
        success: false,
        error: error.message || "Internal server error"
      }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      sendScheduledReminders(env)
    );
  }
};
const APP_ORIGIN = "https://jannieweb.github.io";
const APP_URL = "https://jannieweb.github.io/LunchboxFix/";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": APP_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

function validTime(value) {
  return typeof value === "string" &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function getLocalTime(timezone) {
  const now = new Date();

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23"
  }).formatToParts(now);

  const get = name => parts.find(p => p.type === name)?.value;

  const weekdayMap = {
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
    day: weekdayMap[get("weekday")]
  };
}

async function sendPush(subscription, env, title, body) {
  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY
  };

  const payload = await buildPushPayload({
    data: {
      title,
      body,
      url: APP_URL
    },
    options: {
      ttl: 300
    }
  }, subscription, vapid);

  return await fetch(subscription.endpoint, payload);
}

async function sendScheduledReminders(env) {
  const rows = await env.DB.prepare(`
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

  for (const row of rows.results) {
    try {
      const timezone = row.timezone || "Europe/Nicosia";
      const local = getLocalTime(timezone);
      const days = JSON.parse(row.days || "[]");

      if (!days.includes(local.day)) {
        continue;
      }

      let reminderType = null;
      let title = "";
      let body = "";

      if (
        row.morning_enabled === 1 &&
        row.morning_time === local.time &&
        row.last_morning_sent !== local.date
      ) {
        reminderType = "morning";
        title = "Lunchbox Fix";
        body = "Не забудь взять ланч-бокс с собой!";
      }

      if (
        row.evening_enabled === 1 &&
        row.evening_time === local.time &&
        row.last_evening_sent !== local.date
      ) {
        reminderType = "evening";
        title = "Lunchbox Fix";
        body = "Пора подготовить ланч-бокс на завтра!";
      }

      if (!reminderType) {
        continue;
      }

      const subscription = JSON.parse(row.subscription_json);

      const response = await sendPush(
        subscription,
        env,
        title,
        body
      );

      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare(
          "DELETE FROM push_subscriptions WHERE endpoint = ?"
        ).bind(row.endpoint).run();

        await env.DB.prepare(
          "DELETE FROM reminder_preferences WHERE endpoint = ?"
        ).bind(row.endpoint).run();

        continue;
      }

      if (response.ok) {
        const column = reminderType === "morning"
          ? "last_morning_sent"
          : "last_evening_sent";

        await env.DB.prepare(`
          UPDATE reminder_preferences
          SET ${column} = ?
          WHERE endpoint = ?
        `).bind(local.date, row.endpoint).run();
      }

    } catch (error) {
      console.error("Reminder error:", error.message);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return json({});
    }

    try {
      if (url.pathname === "/health") {
        const result = await env.DB.prepare(
          "SELECT 1 AS connection_test"
        ).first();

        return json({
          app: "Lunchbox Fix",
          database: "connected",
          test: result
        });
      }

      if (
        url.pathname === "/subscribe" &&
        request.method === "POST"
      ) {
        const sub = await request.json();

        if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
          return json({ error: "Invalid subscription" }, 400);
        }

        await env.DB.prepare(`
          INSERT INTO push_subscriptions
          (id, endpoint, subscription_json)
          VALUES (?, ?, ?)
          ON CONFLICT(endpoint)
          DO UPDATE SET subscription_json = excluded.subscription_json
        `).bind(
          crypto.randomUUID(),
          sub.endpoint,
          JSON.stringify(sub)
        ).run();

        return json({ success: true });
      }

      if (
        url.pathname === "/settings" &&
        request.method === "POST"
      ) {
        const settings = await request.json();

        if (!settings.endpoint) {
          return json({ error: "Missing endpoint" }, 400);
        }

        if (
          !validTime(settings.morningTime) ||
          !validTime(settings.eveningTime)
        ) {
          return json({ error: "Invalid reminder time" }, 400);
        }

        const days = settings.days;

        if (
          !Array.isArray(days) ||
          days.some(day =>
            !Number.isInteger(day) || day < 1 || day > 7
          )
        ) {
          return json({ error: "Invalid days" }, 400);
        }

        const timezone = settings.timezone || "Europe/Nicosia";

        try {
          new Intl.DateTimeFormat("en-US", {
            timeZone: timezone
          }).format(new Date());
        } catch {
          return json({ error: "Invalid timezone" }, 400);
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

      return json({ error: "Not found" }, 404);

    } catch (error) {
      console.error(error);
      return json({ error: error.message }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(sendScheduledReminders(env));
  }
};
