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

function getLocalTime(timezone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());

  const p = Object.fromEntries(
    parts.map(item => [item.type, item.value])
  );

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
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}`,
    day: weekdays[p.weekday]
  };
}

async function sendPush(env, subscription, body) {
  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY
  };

  const payload = await buildPushPayload({
    data: {
      title: "Lunchbox Fix",
      body,
      url: APP_URL
    },
    options: { ttl: 3600 }
  }, subscription, vapid);

  return fetch(subscription.endpoint, payload);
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

        if (
          !sub.endpoint ||
          !sub.endpoint.startsWith("https://") ||
          !sub.keys?.p256dh ||
          !sub.keys?.auth
        ) {
          return json({ error: "Invalid subscription" }, 400);
        }

        await env.DB.prepare(`
          INSERT INTO push_subscriptions
          (id, endpoint, subscription_json)
          VALUES (?, ?, ?)
          ON CONFLICT(endpoint)
          DO UPDATE SET
            subscription_json = excluded.subscription_json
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
        const s = await request.json();

        const validTime = value =>
          typeof value === "string" &&
          /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

        if (
          !s.endpoint ||
          !validTime(s.morningTime) ||
          !validTime(s.eveningTime) ||
          !Array.isArray(s.days) ||
          s.days.some(
            d => !Number.isInteger(d) || d < 1 || d > 7
          )
        ) {
          return json({ error: "Invalid settings" }, 400);
        }

        const timezone = s.timezone || "Europe/Nicosia";

        try {
          new Intl.DateTimeFormat("en-GB", {
            timeZone: timezone
          });
        } catch {
          return json({ error: "Invalid timezone" }, 400);
        }

        const subscription = await env.DB.prepare(
          "SELECT endpoint FROM push_subscriptions WHERE endpoint = ?"
        ).bind(s.endpoint).first();

        if (!subscription) {
          return json(
            { error: "Subscription not found" },
            404
          );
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
          ON CONFLICT(endpoint) DO UPDATE SET
            morning_enabled = excluded.morning_enabled,
            morning_time = excluded.morning_time,
            evening_enabled = excluded.evening_enabled,
            evening_time = excluded.evening_time,
            days = excluded.days,
            timezone = excluded.timezone
        `).bind(
          s.endpoint,
          s.morningEnabled ? 1 : 0,
          s.morningTime,
          s.eveningEnabled ? 1 : 0,
          s.eveningTime,
          JSON.stringify([...new Set(s.days)]),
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
    const rows = await env.DB.prepare(`
      SELECT
        r.*,
        p.subscription_json
      FROM reminder_preferences r
      JOIN push_subscriptions p
        ON p.endpoint = r.endpoint
    `).all();

    for (const row of rows.results) {
      try {
        const local = getLocalTime(
          row.timezone || "Europe/Nicosia"
        );

        const days = JSON.parse(row.days || "[]");

        if (!days.includes(local.day)) {
          continue;
        }

        const subscription = JSON.parse(
          row.subscription_json
        );

        const reminders = [
          {
            type: "morning",
            enabled: row.morning_enabled,
            time: row.morning_time,
            last: row.last_morning_sent,
            body: "Пора взять ланч-бокс с собой!"
          },
          {
            type: "evening",
            enabled: row.evening_enabled,
            time: row.evening_time,
            last: row.last_evening_sent,
            body: "Пора подготовить ланч-бокс на завтра!"
          }
        ];

        for (const reminder of reminders) {
          if (
            !reminder.enabled ||
            reminder.time !== local.time ||
            reminder.last === local.date
          ) {
            continue;
          }

          const result = await sendPush(
            env,
            subscription,
            reminder.body
          );

          if (
            result.status === 404 ||
            result.status === 410
          ) {
            await env.DB.prepare(
              "DELETE FROM push_subscriptions WHERE endpoint = ?"
            ).bind(row.endpoint).run();

            await env.DB.prepare(
              "DELETE FROM reminder_preferences WHERE endpoint = ?"
            ).bind(row.endpoint).run();

            break;
          }

          if (result.ok) {
            const column =
              reminder.type === "morning"
                ? "last_morning_sent"
                : "last_evening_sent";

            await env.DB.prepare(`
              UPDATE reminder_preferences
              SET ${column} = ?
              WHERE endpoint = ?
            `).bind(
              local.date,
              row.endpoint
            ).run();
          }
        }

      } catch (error) {
        console.error("Reminder error:", error);
      }
    }
  }
};
