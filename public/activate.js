import { parseActivationParams } from './activation-params.js';

const version = '12.5.0';
const cdn = 'https://www.gstatic.com/firebasejs/' + version;
const form = document.querySelector('#account');
const heading = document.querySelector('#heading');
const intro = document.querySelector('#intro');
const toggle = document.querySelector('#switch');
const reset = document.querySelector('#reset');
const submit = document.querySelector('#submit');
const email = document.querySelector('#email');
const password = document.querySelector('#password');
const status = document.querySelector('#status');
const support = document.querySelector('#support');
const params = parseActivationParams(new URLSearchParams(location.search));
if (!params) {
  heading.textContent = 'This link is not valid';
  intro.textContent = 'Use the activation link from your checkout email.';
  form.hidden = toggle.hidden = true;
  status.textContent = '';
} else {
  document.title = params.label + ' | Kvitka Lili';
}
// Support contact carries a subject pre-filled with the programme from the
// link, so a help request arrives already labelled.
support.href = 'mailto:hello@liliyavorski.com?subject=' + encodeURIComponent(
  params ? 'Kvitka Lili · ' + params.label + ' activation' : 'Kvitka Lili activation');

// Firebase auth codes get explicit, actionable copy — a weak password, an
// existing account or wrong credentials must never fall back to a vague line.
const AUTH_MESSAGES = new Map([
  ['auth/email-already-in-use', 'An account with this email already exists. Sign in below to activate your access.'],
  ['auth/weak-password', 'This password is too weak. Use at least 6 characters including an uppercase letter.'],
  ['auth/password-does-not-meet-requirements', 'This password doesn’t meet the account requirements. Include at least 6 characters with an uppercase letter.'],
  ['auth/missing-password', 'Enter a password.'],
  ['auth/invalid-email', 'Enter a valid email address.'],
  ['auth/invalid-credential', 'Wrong email or password. Check your details, or reset your password.'],
  ['auth/wrong-password', 'Wrong password. Check your password, or reset it below.'],
  ['auth/user-not-found', 'No account with this email yet. Create an account first.'],
  ['auth/user-disabled', 'This account is unavailable. Please contact Kvitka Lili.'],
  ['auth/too-many-requests', 'Too many attempts. Wait a minute and try again.'],
  ['auth/network-request-failed', 'Network problem. Check your connection and try again.'],
  ['auth/operation-not-allowed', 'Email sign-up is temporarily unavailable. Please contact Kvitka Lili.'],
]);

let signingIn = false;
function showMode() {
  if (!params) return;
  heading.textContent = signingIn ? 'Sign in to Kvitka Lili' : 'Create your account';
  intro.textContent = params.label + ' · ' + params.durationLabel +
    ' · Use the email address you entered at checkout.';
  submit.textContent = signingIn ? 'Sign in' : 'Create account';
  toggle.textContent = signingIn ? 'New to Kvitka Lili? Create an account' : 'Already have an account? Sign in';
  password.autocomplete = signingIn ? 'current-password' : 'new-password';
  password.minLength = signingIn ? 1 : 6;
  reset.hidden = !signingIn;
}
showMode();
form.addEventListener('submit', (event) => event.preventDefault());

try {
  const [{ initializeApp }, sdk] = await Promise.all([
    import(cdn + '/firebase-app.js'),
    import(cdn + '/firebase-auth.js'),
  ]);
  const auth = sdk.getAuth(initializeApp({
    apiKey: 'AIzaSyDX5tfoeQ4z2PfMKHeFn2Bm05nYFKzY3iw',
    authDomain: 'kvitka-app.firebaseapp.com',
    projectId: 'kvitka-app',
    appId: '1:935282392603:web:869b41379e5e06031302be',
  }));
  await sdk.setPersistence(auth, sdk.inMemoryPersistence);

  const setBusy = (busy) => {
    submit.disabled = toggle.disabled = reset.disabled = busy;
  };
  setBusy(false);
  status.textContent = '';
  toggle.addEventListener('click', () => {
    signingIn = !signingIn;
    status.textContent = '';
    showMode();
  });

  form.addEventListener('submit', async () => {
    if (submit.disabled) return;
    setBusy(true);
    let signedIn = false;
    status.textContent = signingIn ? 'Signing in…' : 'Creating your account…';
    try {
      const signIn = signingIn ? sdk.signInWithEmailAndPassword : sdk.createUserWithEmailAndPassword;
      const result = await signIn(auth, email.value.trim(), password.value);
      signedIn = true;
      const response = await fetch('/v1/offers/claim', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + await result.user.getIdToken(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ offer: params.offer, duration: params.duration }),
      });
      if (!response.ok) {
        // The form stays visible so a transient failure can simply be retried.
        if (response.status === 403) {
          status.textContent = 'This account is unavailable. Please contact Kvitka Lili.';
        } else if (response.status === 400) {
          status.textContent = 'This activation link is not valid. Please contact Kvitka Lili.';
        } else {
          status.textContent = 'We couldn’t activate your access right now. Try again in a minute, or write to hello@liliyavorski.com.';
        }
        return;
      }
      const claim = await response.json();
      const until = new Date(claim.expiresAt).toLocaleDateString('en-GB',
        { day: 'numeric', month: 'long', year: 'numeric' });
      heading.textContent = 'Your access is active';
      intro.textContent = claim.label + ' · active until ' + until +
        ' · Open the Kvitka Lili app and sign in with the same email address and password.';
      form.hidden = toggle.hidden = reset.hidden = true;
      status.textContent = '';
      password.value = '';
    } catch (error) {
      const message = AUTH_MESSAGES.get(error.code);
      if (signedIn) {
        // The account itself is fine — only the activation request failed.
        status.textContent = 'We couldn’t activate your access. Try again in a minute, or write to hello@liliyavorski.com.';
      } else if (error.code === 'auth/email-already-in-use') {
        signingIn = true;
        showMode();
        status.textContent = message;
      } else if (message) {
        status.textContent = message;
      } else {
        status.textContent = signingIn
          ? 'We couldn’t sign you in. Check your email and password, or reset your password.'
          : 'We couldn’t create your account. Check your details and try again.';
      }
    } finally {
      setBusy(false);
    }
  });

  reset.addEventListener('click', async () => {
    if (!email.value || !email.reportValidity()) {
      email.focus();
      status.textContent = 'Enter your email address to reset your password.';
      return;
    }
    setBusy(true);
    try {
      await sdk.sendPasswordResetEmail(auth, email.value.trim());
      status.textContent = 'If this email has a Kvitka account, check your inbox for a reset link.';
    } catch (error) {
      status.textContent = error.code === 'auth/user-not-found'
        ? 'If this email has a Kvitka account, check your inbox for a reset link.'
        : 'We couldn’t send a reset link right now. Please try again.';
    } finally {
      setBusy(false);
    }
  });
} catch {
  // Invalid links skip the Firebase flow; only a valid page should show a connect error.
  status.textContent = params
    ? 'We couldn’t connect to Kvitka. Reload the page to try again.'
    : '';
}
