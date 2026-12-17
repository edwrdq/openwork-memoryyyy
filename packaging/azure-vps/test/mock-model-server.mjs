#!/usr/bin/env node
// A throwaway OpenAI-compatible chat-completions endpoint for the sync tests.
// It answers from $RESPONSES_FILE (a JSON array of strings, consumed one per
// request) and appends every request body to $REQUESTS_FILE so a test can
// assert the endpoint was, or was not, called.
//
// It writes the port it picked to $PORT_FILE as soon as it is listening.
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";

const portFile = process.env.PORT_FILE;
const responsesFile = process.env.RESPONSES_FILE;
const requestsFile = process.env.REQUESTS_FILE;

if (!portFile || !responsesFile || !requestsFile) {
  process.stderr.write("mock-model-server: PORT_FILE, RESPONSES_FILE and REQUESTS_FILE are required\n");
  process.exit(2);
}

let served = 0;

async function nextResponse() {
  const raw = await readFile(responsesFile, "utf8").catch(() => "[]");
  const list = JSON.parse(raw || "[]");
  const value = Array.isArray(list) ? list[served] : undefined;
  served += 1;
  return typeof value === "string" ? value : "";
}

const server = createServer(async (request, response) => {
  if (request.method !== "POST") {
    response.writeHead(405).end();
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  await appendFile(requestsFile, `${body}\n`);
  await appendFile(`${requestsFile}.paths`, `${request.url}\n`);

  const content = await nextResponse();
  const payload = JSON.stringify({
    id: "mock",
    object: "chat.completion",
    model: "mock-merge-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  });
  response.writeHead(200, { "content-type": "application/json" });
  response.end(payload);
});

server.listen(0, "127.0.0.1", async () => {
  const address = server.address();
  await writeFile(portFile, String(address.port));
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
