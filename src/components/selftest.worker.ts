/// <reference lib="webworker" />
import { runSelfTests } from "../lib/nova/selftest";

self.onmessage = () => self.postMessage(runSelfTests());
