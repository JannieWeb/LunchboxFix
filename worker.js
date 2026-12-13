export default {
  async fetch(request, env) {
    try {
      const result = await env.DB.prepare(
        "SELECT 1 AS connection_test"
      ).first();

      return Response.json({
        app: "Lunchbox Fix",
        database: "connected",
        test: result
      });

    } catch (error) {
      return Response.json({
        app: "Lunchbox Fix",
        database: "error",
        message: error.message
      }, { status: 500 });
    }
  }
};
