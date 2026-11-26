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
const params = parseActivationParams(new URLSearchParams(location.search));
if (!params) {
  heading.textContent = 'This link is not valid';
  intro.textContent = 'Use the activation link from your checkout email.';
  form.hidden = toggle.hidden = true;
  status.textContent = '';
} else {
  document.title = params.label + ' | Kvitka Lili';
}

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
      const response = await fetch('/v1/account/profile', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + await result.user.getIdToken() },
      });
      if (!response.ok) {
        if (response.status === 403) {
          status.textContent = 'This account is unavailable. Please contact Kvitka Lili.';
          return;
        }
        throw new Error('Profile setup failed');
      }
      heading.textContent = 'Your account is ready';
      intro.textContent = 'Open the Kvitka Lili app and sign in with the same email address and password.';
      form.hidden = toggle.hidden = reset.hidden = true;
      status.textContent = '';
      password.value = '';
    } catch (error) {
      if (signedIn || error.code === 'auth/email-already-in-use') {
        signingIn = true;
        showMode();
        status.textContent = signedIn
          ? 'We couldn’t finish setting up your profile. Sign in again to retry.'
          : 'If you already have a Kvitka account, sign in or reset your password.';
      } else if (error.code === 'auth/weak-password') {
        status.textContent = 'Choose a stronger password and try again.';
      } else {
        status.textContent = signingIn
          ? 'We couldn’t sign you in. Check your email and password and try again.'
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
