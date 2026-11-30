/* Firebase Authentication browser adapter. Firebase SDK is loaded by index.html. */
(() => {
  'use strict';
  let auth = null;

  function init(firebaseConfig) {
    if (!window.firebase || !window.firebase.auth) throw new Error('Firebase Authentication SDK could not be loaded');
    const app = window.firebase.apps.find((item) => item.name === '[DEFAULT]')
      || window.firebase.initializeApp(firebaseConfig);
    auth = window.firebase.auth(app);
    return auth.setPersistence(window.firebase.auth.Auth.Persistence.LOCAL).then(() => auth);
  }

  function currentUser() { return auth?.currentUser ?? null; }
  async function headers() {
    const user = currentUser();
    return user ? { authorization: 'Bearer ' + await user.getIdToken() } : {};
  }

  async function createAccount(email, password) {
    const result = await auth.createUserWithEmailAndPassword(email, password);
    await result.user.sendEmailVerification();
    return result.user;
  }

  const friendlyError = (err) => {
    const messages = {
      'auth/email-already-in-use': 'An account already uses this email. Sign in instead.',
      'auth/invalid-credential': 'Email or password is incorrect.',
      'auth/user-not-found': 'No account was found for this email.',
      'auth/wrong-password': 'Email or password is incorrect.',
      'auth/weak-password': 'Use a stronger password (at least 6 characters).',
      'auth/invalid-email': 'Enter a valid email address.',
      'auth/popup-closed-by-user': 'The Google sign-in window was closed before completion.',
      'auth/popup-blocked': 'Your browser blocked the Google sign-in window. Allow pop-ups and try again.',
      'auth/too-many-requests': 'Too many attempts. Wait a moment before trying again.',
      'auth/network-request-failed': 'Network error. Check your connection and try again.',
    };
    return messages[err?.code] || 'Sign-in could not be completed. Check your details and try again.';
  };

  window.AuthProvider = {
    init,
    currentUser,
    headers,
    onAuthStateChanged(callback) {
      if (!auth) throw new Error('Firebase Authentication has not been initialized');
      return auth.onAuthStateChanged(callback);
    },
    signInEmail(email, password) { return auth.signInWithEmailAndPassword(email, password).then((r) => r.user); },
    createAccount,
    signInGoogle() {
      const provider = new window.firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      return auth.signInWithPopup(provider).then((r) => r.user);
    },
    async sendVerification() {
      const user = currentUser();
      if (!user) throw new Error('Sign in before requesting a verification email');
      await user.sendEmailVerification();
    },
    async reload() {
      const user = currentUser();
      if (!user) return null;
      await user.reload();
      return currentUser();
    },
    resetPassword(email) { return auth.sendPasswordResetEmail(email); },
    signOut() { return auth.signOut(); },
    friendlyError,
  };
})();