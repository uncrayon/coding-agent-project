// A scripted execution node; see apps/control-plane/dev/fake-node.ts.
import { main } from "../apps/control-plane/dev/fake-node.ts";

await main(process.argv.slice(2));
