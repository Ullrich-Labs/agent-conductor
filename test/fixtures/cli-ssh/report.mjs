import { request } from "node:http";

const submission = request({
  socketPath: process.env.AGENT_REPORT_SOCKET, method: "POST", headers: { "content-type": "application/json" },
}, (response) => {
  response.resume();
  console.log(response.statusCode);
  process.exitCode = response.statusCode === 204 ? 0 : 1;
});
submission.on("error", () => {
  console.log(410);
  process.exitCode = 1;
});
process.stdin.pipe(submission);
