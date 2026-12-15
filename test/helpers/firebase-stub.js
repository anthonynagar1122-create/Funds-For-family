'use strict';

// Browser tests stub Firebase's compat SDK and provide a verified mock user.
async function routeFirebase(page) {
  const stub = `
    window.firebase = {
      apps: [],
      initializeApp(config) {
        const user = {
          uid: 'firebase-test-user',
          email: 'member@example.com',
          emailVerified: true,
          async getIdToken() { return 'mock-firebase-id-token'; },
          async sendEmailVerification() {},
        };
        const auth = {
          currentUser: user,
          onAuthStateChanged(callback) { Promise.resolve().then(() => callback(user)); },
          async signOut() { this.currentUser = null; window.__signedOut = (window.__signedOut || 0) + 1; },
          async signInWithEmailAndPassword() { return { user }; },
          async createUserWithEmailAndPassword() { return { user }; },
        };
        const app = { auth: () => auth };
        this.apps = [app];
        this._app = app;
        return app;
      },
      app() { return this._app; },
      auth() { return this._app?.auth(); },
    };
  `;
  await page.route('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: stub }));
  await page.route('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: '' }));
}

module.exports = { routeFirebase };
