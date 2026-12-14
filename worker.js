import { buildPushPayload } from "@block65/webcrypto-web-push";

const APP_ORIGIN = "https://jannieweb.github.io";
const APP_URL = "https://jannieweb.github.io/LunchboxFix/";

// Допустимая задержка запуска Cron после назначенного времени.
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

// Проверяет, наступило ли время напоминания.
// Учитывает задержку Cron до 5 минут.
function isReminderDue(scheduledTime, currentTime) {
  if (!validTime(scheduledTime) || !validTime(currentTime)) {
    return false;
  }

  const [scheduledHours, scheduledMinutes] =
    scheduledTime.split(":").map(Number);

  const [currentHours, currentMinutes] =
    currentTime.split(":").map(Number);

  const scheduledTotal =
    scheduledHours * 60 + scheduledMinutes;

  const currentTotal =
    currentHours * 60 + currentMinutes;

  const difference = currentTotal - scheduledTotal;

  return (
    difference >= 0 &&
    difference <= REMINDER_GRACE_MINUTES
  );
}

async function sendPush(subscription, env, title, body) {
  if (
    !env.VAPID_SUBJECT ||
    !env.VAPID_PUBLIC_KEY ||
    !env.VAPID_PRIVATE_KEY
  ) {
    throw new Error("VAPID configuration is incomplete");
  }

  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY
  };

  const message = JSON.stringify({
    title,
    body,
    url: APP_URL
  });

  const request = await buildPushPayload(
    { data: message },
    subscription,
    vapid
  );

  return fetch(subscription.endpoint, request);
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
  const morning = type === "morning";

  const enabled = morning
    ? row.morning_enabled
    : row.evening_enabled;

  const scheduledTime = morning
    ? row.morning_time
    : row.evening_time;

  const lastSent = morning
    ? row.last_morning_sent
    : row.last_evening_sent;

  if (
    Number(enabled) !== 1 ||
    !isReminderDue(scheduledTime, local.time) ||
    lastSent === local.date
  ) {
    return;
  }

  let subscription;

  try {
    subscription = JSON.parse(row.subscription_json);
  } catch {
    await deleteSubscription(env, row.endpoint);
    return;
  }

  if (!validSubscription(subscription)) {
    await deleteSubscription(env, row.endpoint);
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
    await deleteSubscription(env, row.endpoint);
    return;
  }

  if (!response.ok) {
    const details = await response.text().catch(() => "");

    throw new Error(
      `Push service returned ${response.status}: ${details}`
    );
  }

  const column = morning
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

      let days;

      try {
        days = JSON.parse(row.days || "[]");
      } catch {
        console.error("Invalid reminder days:", row.endpoint);
        continue;
      }

      if (
        !Array.isArray(days) ||
        !days.includes(local.day)
      ) {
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
        "Reminder failed:",
        error?.message || error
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

  if (
    typeof settings.endpoint !== "string" ||
    !settings.endpoint.startsWith("https://")
  ) {
    return json({
      success: false,
      error: "Invalid subscription endpoint"
    }, 400);
  }

  if (
    !validTime(settings.morningTime) ||
    !validTime(settings.eveningTime)
  ) {
    return json({
      success: false,
      error: "Invalid reminder time"
    }, 400);
  }

  if (
    typeof settings.morningEnabled !== "boolean" ||
    typeof settings.eveningEnabled !== "boolean"
  ) {
    return json({
      success: false,
      error: "Invalid reminder settings"
    }, 400);
  }

  if (
    !Array.isArray(settings.days) ||
    settings.days.some(day =>
      !Number.isInteger(day) ||
      day < 1 ||
      day > 7
    )
  ) {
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
    const origin = request.headers.get("Origin");

    if (origin && origin !== APP_ORIGIN) {
      return json({
        success: false,
        error: "Origin not allowed"
      }, 403);
    }

    if (request.method === "OPTIONS") {
      return json({});
    }

    try {
      if (
        request.method === "GET" &&
        url.pathname === "/health"
      ) {
        const result = await env.DB.prepare(
          "SELECT 1 AS connection_test"
        ).first();

        return json({
          success: true,
          app: "Lunchbox Fix",
          database: result ? "connected" : "error"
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
      console.error("Worker error:", error);

      return json({
        success: false,
        error: error?.message || "Internal server error"
      }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      sendScheduledReminders(env)
    );
  }
};
