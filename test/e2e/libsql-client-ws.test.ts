import { describe } from "vitest";
import { describeLibsqlClient } from "../support/libsql-client-suite";

describe("@libsql/client over WebSocket", () => describeLibsqlClient("ws"));
