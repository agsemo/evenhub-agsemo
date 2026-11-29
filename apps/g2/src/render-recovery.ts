/** Replace the app WebView contents with a safe, explicit recovery action after a stalled draw. */
export function showRenderRecovery(reload: () => void = () => window.location.reload()): void {
  const app = document.getElementById('app');
  if (app === null) return;
  const alert = document.createElement('section');
  alert.className = 'render-recovery';
  alert.setAttribute('role', 'alert');
  const title = document.createElement('h1');
  title.textContent = 'Display update failed';
  const message = document.createElement('p');
  message.textContent = 'The glasses display may be out of date. Reload the app to fetch the latest state. No pending action will be confirmed.';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Reload app';
  button.addEventListener('click', reload);
  alert.append(title, message, button);
  app.replaceChildren(alert);
}
