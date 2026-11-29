import { createServer } from "node:http";

createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  if (request.url === "/scenario") {
    response.end(`<!doctype html><title>E2E scenario</title>
      <label for="order">Order name</label><input id="order" aria-label="Order name"><button type="button">Save order</button><p role="status"></p>
      <script>
        document.querySelector('button').addEventListener('click', () => {
          document.querySelector('[role=status]').textContent = 'Saved ' + document.querySelector('input').value;
        });
      </script>`);
  } else if (request.url === "/preview") {
    response.end("<!doctype html><title>E2E self-check</title><main>Waiting</main><script>setTimeout(() => { document.querySelector('main').textContent = 'E2E sandbox ready'; }, 1800);</script>");
  } else {
    response.end("<!doctype html><title>E2E self-check</title><main>E2E sandbox ready</main>");
  }
}).listen(17771, "127.0.0.1");
