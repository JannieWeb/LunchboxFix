export default {
  async fetch(request) {
return new Response("Lunchbox Fix server is running! Version 3", {
      headers: {
        "Content-Type": "text/plain"
      }
    });
  }
};
