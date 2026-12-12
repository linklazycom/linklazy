const { createServer } = require("http");
const { parse } = require("url");
const next = require("next");
const port = process.env.PORT || 3000;
const app = next({ dev: false });
const handle = app.getRequestHandler();
app.prepare().then(() => {
  createServer((req, res) => {
    const host = (req.headers.host || "").split(":")[0];
    if (host === "linklazy.com") {
      res.writeHead(301, { Location: `https://www.linklazy.com${req.url}` });
      return res.end();
    }
    handle(req, res, parse(req.url, true));
  }).listen(port, () => console.log(`LinkLazy ready on port ${port}`));
});
