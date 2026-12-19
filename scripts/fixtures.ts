import { fixtures } from "@relay/contracts";
console.log(JSON.stringify(fixtures(Number(process.argv[2] ?? 1))));
