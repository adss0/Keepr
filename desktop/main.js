// Keepr for Windows: a window onto the published web app, so it's always the latest version without reinstalling.
const { app, BrowserWindow, session, shell } = require("electron");
const path = require("node:path");

const APP_URL = "https://keepr-receipts.expo.app";
const APP_ORIGIN = new URL(APP_URL).origin;
/** Sign-in pages that must open inside the window so the session comes back to Keepr. Only Keepr's own Supabase project. */
const SIGN_IN_HOSTS = ["pfqclllmquqfzuqfxffl.supabase.co", "accounts.google.com"];
/** Browser permissions Keepr uses. Electron grants every permission to every page unless told otherwise. */
const PERMISSIONS = ["clipboard-sanitized-write"];

function staysInWindow(url) {
  try {
    const { origin, hostname, protocol } = new URL(url);
    return origin === APP_ORIGIN || (protocol === "https:" && SIGN_IN_HOSTS.includes(hostname));
  } catch {
    return false;
  }
}

function openOutside(url) {
  // Only web links: never hand file:// or other schemes to the system.
  if (/^https?:\/\//.test(url)) shell.openExternal(url);
}

// Links to other sites (a shop's page, help pages) open in the normal browser. Applies to every window, including
// ones a page opens.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (staysInWindow(url)) return { action: "allow" };
    openOutside(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (staysInWindow(url)) return;
    event.preventDefault();
    openOutside(url);
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
});

function limitPermissions() {
  const allowed = (contents, permission) =>
    PERMISSIONS.includes(permission) && !!contents && contents.getURL().startsWith(`${APP_ORIGIN}/`);
  session.defaultSession.setPermissionRequestHandler((contents, permission, done) => done(allowed(contents, permission)));
  session.defaultSession.setPermissionCheckHandler((contents, permission) => allowed(contents, permission));
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 380,
    minHeight: 560,
    title: "Keepr",
    icon: path.join(__dirname, "icon.png"),
    backgroundColor: "#21201C",
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  // No internet: a plain page with a retry button instead of Chromium's error.
  win.webContents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && url.startsWith(APP_ORIGIN)) win.loadFile(path.join(__dirname, "offline.html"));
  });

  win.loadURL(APP_URL);
}

// One Keepr window at a time: opening it again brings the existing one forward.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(() => {
    limitPermissions();
    createWindow();
  });
  app.on("window-all-closed", () => app.quit());
}
