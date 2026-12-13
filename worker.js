import { buildPushPayload } from "@block65/webcrypto-web-push";

const APP_ORIGIN = "https://jannieweb.github.io";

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

      if (url.pathname === "/subscribe" &&
          request.method === "POST") {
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

      if (url.pathname === "/test-push" &&
          request.method === "POST") {
        const rows = await env.DB.prepare(
          "SELECT endpoint, subscription_json FROM push_subscriptions"
        ).all();

        const vapid = {
          subject: env.VAPID_SUBJECT,
          publicKey: env.VAPID_PUBLIC_KEY,
          privateKey: env.VAPID_PRIVATE_KEY
        };

        const results = [];

        for (const row of rows.results) {
          const sub = JSON.parse(row.subscription_json);

          try {
            const payload = await buildPushPayload({
              data: {
                title: "Lunchbox Fix",
                body: "Тестовое уведомление работает!",
                url: "https://jannieweb.github.io/LunchboxFix/"
              },
              options: { ttl: 60 }
            }, sub, vapid);

            const sent = await fetch(sub.endpoint, payload);

            if (sent.status === 404 || sent.status === 410) {
              await env.DB.prepare(
                "DELETE FROM push_subscriptions WHERE endpoint = ?"
              ).bind(row.endpoint).run();
            }

            results.push({ status: sent.status });
          } catch (error) {
            results.push({ error: error.message });
          }
        }

        return json({
          subscriptions: rows.results.length,
          results
        });
      }

      return json({ error: "Not found" }, 404);

    } catch (error) {
      return json({ error: error.message }, 500);
    }
  }
};
