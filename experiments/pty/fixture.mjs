import { createInterface } from "node:readline";

const input = createInterface({ input: process.stdin, terminal: false });
let echoCount = 0;

process.on("SIGINT", () => console.log(`fixture interrupt pid=${process.pid}`));
process.stdout.on("resize", () => {
  console.log(`fixture size ${process.stdout.columns}x${process.stdout.rows}`);
});

input.on("line", (line) => {
  if (line.startsWith("echo ")) {
    echoCount += 1;
    console.log(`fixture echo ${echoCount} ${line.slice(5)}`);
  }
  if (line === "status") {
    console.log(`fixture status pid=${process.pid} echoes=${echoCount}`);
  }
});

console.log(`fixture ready pid=${process.pid}`);
