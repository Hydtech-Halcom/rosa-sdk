import { createRosaConnector } from "@hydtech/rosa-sdk";
import { createServer } from "node:http";

const rosa = createRosaConnector({
  apiKey: process.env.ROSA_API_KEY ?? "",
  systemName: "My System",
  systemDescription: "Describe your system",
  tables: [],
});

createServer(rosa.node()).listen(3005, () => {
  console.log("ROSA SDK listening on http://localhost:3005/rosa");
});
