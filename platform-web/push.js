// platform-web/push.js — window.platformAdapter.push: this device's side of
// the forgotten-timer notifications. core/reminders.js owns the switch in
// Settings, cloudflare/src/push.js sends, service-worker.js shows them.
// On iPhone this exists only in the app opened from the Home Screen icon.
const webPush = (() => {
  const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

  async function current() {
    // Not `ready`: that never settles if the worker failed to register.
    const registration = await navigator.serviceWorker.getRegistration();
    return registration ? registration.pushManager.getSubscription() : null;
  }

  function keyBytes(base64url) {
    const raw = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  function sameKey(subscription, key) {
    const existing = subscription.options && subscription.options.applicationServerKey;
    if (!existing) return true;
    const a = new Uint8Array(existing);
    return a.length === key.length && a.every((byte, i) => byte === key[i]);
  }

  return {
    async status() {
      if (!supported()) {
        // An iPad calls itself a Mac, but only an iPad has a touch screen.
        const apple = /iPhone|iPad/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
        return apple ? "install" : "unsupported";
      }
      if (Notification.permission === "denied") return "blocked";
      return Notification.permission === "granted" && (await current()) ? "on" : "off";
    },

    // Must be the first thing a tap does. -> "blocked" | "off" (allowed,
    // not subscribed yet). Throws if the question was closed unanswered.
    async requestPermission() {
      const answer = await Notification.requestPermission();
      if (answer === "denied") return "blocked";
      if (answer !== "granted") throw new Error("Notifications weren't allowed.");
      return "off";
    },

    // -> { endpoint, keys: { p256dh, auth } }
    async subscribe(publicKey) {
      const key = keyBytes(publicKey);
      let subscription = await current();
      if (subscription && !sameKey(subscription, key)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      if (!subscription) {
        const registration = await navigator.serviceWorker.ready;
        subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      }
      const { endpoint, keys } = subscription.toJSON();
      return { endpoint, keys };
    },

    // -> the removed subscription's endpoint, or null
    async unsubscribe() {
      const subscription = await current();
      if (!subscription) return null;
      await subscription.unsubscribe();
      return subscription.endpoint;
    },
  };
})();
