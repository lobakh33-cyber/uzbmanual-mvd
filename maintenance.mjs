import path from "node:path";
import fs from "node:fs";

const FILE_PATH = import.meta.url;
const PROJECT_ROOT = path.dirname(new URL(FILE_PATH).pathname);
const SITE_ROOT = PROJECT_ROOT;
const STATUS_ENDPOINT = "/api/maintenance-status";
const MAINTENANCE_FLAG = path.join(PROJECT_ROOT, "maintenance.flag");

let maintenanceMode = fs.existsSync(MAINTENANCE_FLAG);

export function createMaintenanceGate() {
  return (request, response, next) => {
    if (request.path === STATUS_ENDPOINT) {
      if (fs.existsSync(MAINTENANCE_FLAG) !== maintenanceMode) {
        maintenanceMode = !maintenanceMode;
      }
      return response.status(200).json({ maintenance: maintenanceMode });
    }
    if (maintenanceMode && request.path === "/") {
      const maintenancePage = path.join(SITE_ROOT, "maintenance.html");
      if (fs.existsSync(maintenancePage)) {
        return response.status(503).sendFile(maintenancePage);
      }
    }
    next();
  };
}

export default { createMaintenanceGate };
