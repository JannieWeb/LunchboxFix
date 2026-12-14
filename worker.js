import { buildPushPayload } from "@block65/webcrypto-web-push";

const APP_ORIGIN = "https://jannieweb.github.io";
const APP_URL = "https://jannieweb.github.io/LunchboxFix/";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": APP_ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS
  });
}

function validTime(value) {
  return typeof value === "string" &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function validDays(value) {
  return Array.isArray(value) &&
    value.every(day =>
      Number.isInteger(day) && day >= 1 && day <= 7
    );
}

function validClientId(value) {
  return typeof value === "string" &&
    /^[a-f0-9-]{36}$/i.test(value);
}

function getLocalDateTime() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Nicosia",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23"
  }).formatToParts(new Date());

  const values = Object.fromEntries(
    parts.map(part => [part.type, part.value])
  );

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
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
    weekday: weekdayMap[values.weekday]
  };
}

function getVapid(env) {
  if (
    !env.VAPID_SUBJECT ||
    !env.VAPID_PUBLIC_KEY ||
    !env.VAPID_PRIVATE_KEY
  ) {
    throw new Error("VAPID secrets are not configured.");
  }

  return {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY
  };
}

async function handleRequest(request, env) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: CORS_HEADERS
    });
  }

  if (request.method === "GET" && url.pathname === "/api/public-key") {
    if (!env.VAPID_PUBLIC_KEY) {
      return json({ error: "Push keys are not configured." }, 500);
    }

    return json({ publicKey: env.VAPID_PUBLIC_KEY });
  }

  if (request.method === "POST" && url.pathname === "/api/preferences") {
    const data = await request.json();

    if (
      !validClientId(data.clientId) ||
      !validTime(data.morningTime) ||
      !validTime(data.eveningTime) ||
      !validDays(data.morningDays) ||
      !validDays(data.eveningDays)
    ) {
      return json({ error: "Invalid preferences." }, 400);
    }

    await env.DB.prepare(`
      INSERT INTO reminder_preferences (
        client_id,
        morning_time,
        evening_time,
        morning_days,
        evening_days,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        morning_time = excluded.morning_time,
        evening_time = excluded.evening_time,
        morning_days = excluded.morning_days,
        evening_days = excluded.evening_days,
        updated_at = excluded.updated_at
    `).bind(
      data.clientId,
      data.morningTime,
      data.eveningTime,
      JSON.stringify(data.morningDays),
      JSON.stringify(data.eveningDays),
      new Date().toISOString()
    ).run();

    return json({ success: true });
  }

  if (request.method === "POST" && url.pathname === "/api/subscribe") {
    const data = await request.json();
    const subscription = data.subscription;

    if (
      !validClientId(data.clientId) ||
      !subscription ||
      typeof subscription.endpoint !== "string" ||
      !subscription.endpoint.startsWith("https://") ||
      !subscription.keys ||
      typeof subscription.keys.p256dh !== "string" ||
      typeof subscription.keys.auth !== "string"
    ) {
      return json({ error: "Invalid push subscription." }, 400);
    }

    await env.DB.prepare(`
      INSERT INTO push_subscriptions (
        client_id,
        endpoint,
        subscription_json,
        updated_at
      )
      VALUES (?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        client_id = excluded.client_id,
        subscription_json = excluded.subscription_json,
        updated_at = excluded.updated_at
    `).bind(
      data.clientId,
      subscription.endpoint,
      JSON.stringify(subscription),
      new Date().toISOString()
    ).run();

    return json({ success: true });
  }

  return json({ error: "Not found." }, 404);
}

async function sendReminders(env) {
  const now = getLocalDateTime();

  const { results: preferences } = await env.DB.prepare(`
    SELECT *
    FROM reminder_preferences
    WHERE morning_time = ?
       OR evening_time = ?
  `).bind(now.time, now.time).all();

  for (const preference of preferences) {
    const reminders = [
      {
        type: "morning",
        time: preference.morning_time,
        days: JSON.parse(preference.morning_days),
        title: "Lunchbox Fix",
        body: "Не забудь взять ланч-бокс!"
      },
      {
        type: "evening",
        time: preference.evening_time,
        days: JSON.parse(preference.evening_days),
        title: "Lunchbox Fix",
        body: "Пора подготовить ланч-бокс на завтра!"
      }
    ];

    for (const reminder of reminders) {
      if (
        reminder.time !== now.time ||
        !reminder.days.includes(now.weekday)
      ) {
        continue;
      }

      const reservation = await env.DB.prepare(`
        INSERT OR IGNORE INTO sent_reminders (
          client_id,
          reminder_date,
          reminder_type
        )
        VALUES (?, ?, ?)
      `).bind(
        preference.client_id,
        now.date,
        reminder.type
      ).run();

      if (reservation.meta.changes === 0) {
        continue;
      }

      const { results: subscriptions } = await env.DB.prepare(`
        SELECT endpoint, subscription_json
        FROM push_subscriptions
        WHERE client_id = ?
      `).bind(preference.client_id).all();

      let delivered = false;

      for (const row of subscriptions) {
        try {
          const subscription = JSON.parse(row.subscription_json);

          const payload = await buildPushPayload(
            {
              data: {
                title: reminder.title,
                body: reminder.body,
                url: APP_URL
              },
              options: {
                ttl: 3600,
                urgency: "normal"
              }
            },
            subscription,
            getVapid(env)
          );

          const response = await fetch(subscription.endpoint, payload);

          if (response.status === 404 || response.status === 410) {
            await env.DB.prepare(`
              DELETE FROM push_subscriptions
              WHERE endpoint = ?
            `).bind(row.endpoint).run();
          } else if (response.ok) {
            delivered = true;
          } else {
            console.error(
              "Push service error:",
              response.status,
              await response.text()
            );
          }
        } catch (error) {
          console.error("Push delivery failed:", error);
        }
      }

      if (!delivered) {
        await env.DB.prepare(`
          DELETE FROM sent_reminders
          WHERE client_id = ?
            AND reminder_date = ?
            AND reminder_type = ?
        `).bind(
          preference.client_id,
          now.date,
          reminder.type
        ).run();
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");

    if (origin && origin !== APP_ORIGIN) {
      return new Response("Forbidden", { status: 403 });
    }

    try {
      return await handleRequest(request, env);
    } catch (error) {
      console.error("Request failed:", error);
      return json({ error: "Internal server error." }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      sendReminders(env).catch(error => {
        console.error("Reminder processing failed:", error);
      })
    );
  }
};
