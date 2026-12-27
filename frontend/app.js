const { API_BASE_URL } = window.NIMBUSLAB_CONFIG;

const apiUrlDisplay = document.getElementById('api-url-display');
const healthStatus = document.getElementById('health-status');
const healthOutput = document.getElementById('health-output');
const checkHealthBtn = document.getElementById('check-health-btn');

const healthUrl = `${API_BASE_URL}/health`;
apiUrlDisplay.textContent = healthUrl;

/**
 * Fetches GET /health from the backend and renders the JSON response.
 */
async function checkHealth() {
  healthStatus.textContent = 'Checking...';
  healthStatus.className = 'status';

  try {
    const res = await fetch(healthUrl);
    const data = await res.json();

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    healthStatus.textContent = 'Healthy (200 OK)';
    healthStatus.className = 'status ok';
    healthOutput.textContent = JSON.stringify(data, null, 2);
  } catch (err) {
    healthStatus.textContent = `Error: ${err.message}`;
    healthStatus.className = 'status error';
    healthOutput.textContent = JSON.stringify({ error: err.message }, null, 2);
  }
}

checkHealthBtn.addEventListener('click', checkHealth);
checkHealth();
