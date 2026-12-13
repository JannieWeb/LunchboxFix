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
