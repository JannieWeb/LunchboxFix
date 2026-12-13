export default {
  async fetch(request) {
    return new Response("Lunchbox Fix server is running!", {
      headers: {
        "Content-Type": "text/plain"
      }
    });
  }
};
