import { runLab } from "./labs.ts";
import { bookingStage } from "./stages.ts";

try {
  const [scenario = "opening", stage, directory] = process.argv.slice(2);
  const result =
    scenario === "booking-stage"
      ? await bookingStage(stage, directory)
      : await runLab(scenario);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Lab failed");
  process.exitCode = 1;
}
