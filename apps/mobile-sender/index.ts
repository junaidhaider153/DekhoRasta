// Top-level side-effect import MUST run before registerRootComponent so headless OS
// background wakeups always find TaskManager.defineTask("RASTALIVE_BG_LOCATION").
import "./src/tasks/backgroundLocationTask";

import { registerRootComponent } from "expo";
import App from "./src/App";

registerRootComponent(App);
