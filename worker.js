export default {
  async fetch(request) {
return new Response("Lunchbox Fix server is running! Version 2", {
      headers: {
        "Content-Type": "text/plain"
      }
    });
  }
};
