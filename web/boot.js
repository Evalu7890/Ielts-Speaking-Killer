// A classic script can run from a double-clicked HTML file; ES modules cannot.
// Always use the local HTTP app so that modules, recording and APIs share an origin.
(() => {
  if (window.location.protocol === 'file:') {
    const destination = new URL('http://localhost:8765/');
    destination.hash = window.location.hash;
    window.location.replace(destination.href);
    return;
  }
  let resourceFailed = false;
  const showFailure = () => {
    const banner = document.getElementById('startup-error');
    if (banner && resourceFailed) banner.hidden = false;
  };
  window.addEventListener('error', event => {
    if (!['app-styles', 'app-entry'].includes(event.target?.id)) return;
    resourceFailed = true;
    showFailure();
  }, true);
  document.addEventListener('DOMContentLoaded', () => {
    showFailure();
    const retry = document.getElementById('reload-page');
    if (retry) retry.addEventListener('click', () => window.location.reload());
  });
})();
