// The bundled-Node client of peer-probe (docs/M5-PLAN.md §5 macOS row M2): connects, sends "n", holds.
import { connect } from "node:net";
const s = connect(Number(process.argv[2]), "127.0.0.1", () => s.write("n"));
s.on("data", () => {});
s.on("close", () => process.exit(0));
