import { parentPort, workerData } from "node:worker_threads";
import { BookingClient } from "./capacity.ts";

// Each test contender owns a real SQLite connection in its own Node worker.
if (!parentPort) throw new Error("Start the contender from the capacity test");
const port = parentPort;
const { museum, visitor } = workerData;
const client = new BookingClient(museum, visitor);
const openings = client.openings();
client.approve("move", "14:00", client.booking().revision);
port.once("message", () => {
  try {
    port.postMessage({ visitor, outcome: client.commit("move"), booking: client.booking() });
  } finally {
    client.close();
    port.close();
  }
});
port.postMessage({ visitor, openings });
