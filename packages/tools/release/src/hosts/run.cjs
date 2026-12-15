"use strict";
// Runs in Node, outside of the engine's tools. Reads a request from standard input and sends the answer through the channel to the engine.

/** @param {(request: object) => Promise<object>} work */
module.exports = async (work) => {
  const send = process.send.bind(process);
  // Not for the package.
  process.send = undefined;
  let answer;
  try {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    answer = { receipt: await work(JSON.parse(input)) };
  } catch (error) {
    answer = { error: String((error && (error.message || error.errMsg)) || error) };
  }
  // What the package printed comes first, because the answer ends this process.
  process.stdout.write("", () => process.stderr.write("", () => send(answer)));
  // The engine ends this process when it has the answer: as long as it runs, its helpers can be found. The packages leave
  // timers and sockets open, so without the engine it has to end itself.
  setTimeout(() => process.exit(), 10_000);
};
