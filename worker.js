const APP_ORIGIN = "https://jannieweb.github.io";

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": APP_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return response({}, 200);
    }

    try {
      if (url.pathname === "/health") {
        const result = await env.DB.prepare(
          "SELECT 1 AS connection_test"
        ).first();

        return response({
          app: "Lunchbox Fix",
          database: "connected",
          test: result
        });
      }

      if (url.pathname === "/subscribe" && request.method === "POST") {
        const subscription = await request.json();

        if (
          !subscription.endpoint ||
          !subscription.endpoint.startsWith("https://") ||
          !subscription.keys?.p256dh ||
          !subscription.keys?.auth
        ) {
          return response({ error: "Invalid subscription" }, 400);
        }

        await env.DB.prepare(`
          INSERT INTO push_subscriptions
          (id, endpoint, subscription_json)
          VALUES (?, ?, ?)
          ON CONFLICT(endpoint)
          DO UPDATE SET subscription_json = excluded.subscription_json
        `).bind(
          crypto.randomUUID(),
          subscription.endpoint,
          JSON.stringify(subscription)
        ).run();

        return response({ success: true });
      }

      if (url.pathname === "/subscribe" && request.method === "DELETE") {
        const data = await request.json();

        await env.DB.prepare(
          "DELETE FROM push_subscriptions WHERE endpoint = ?"
        ).bind(data.endpoint).run();

        return response({ success: true });
      }

      return response({ error: "Not found" }, 404);

    } catch (error) {
      return response({
        error: "Server error",
        message: error.message
      }, 500);
    }
  }
};
