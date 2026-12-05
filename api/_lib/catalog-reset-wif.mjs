import { getVercelOidcToken } from '@vercel/oidc';
import { ExternalAccountClient } from 'google-auth-library';

const PROJECT_ID = 'kartustock-8c988';
const POOL_ID = 'vercel-legacy-archive';
const PROVIDER_ID = 'vercel-production';
const EXECUTOR_SERVICE_ACCOUNT = `ks-catalog-reset-executor@${PROJECT_ID}.iam.gserviceaccount.com`;
const STS_TOKEN_URL = 'https://sts.googleapis.com/v1/token';
const IAM_CREDENTIALS_ROOT = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts';

let cachedClient = null;
let cachedKey = '';
let testTokenProvider = null;

function env(name) { return String(process.env[name] || '').trim(); }
function fail(code, message) {
  const error = new Error(message);
  error.status = 503;
  error.code = code;
  return error;
}

function readConfig() {
  if (env('GCP_PROJECT_ID') !== PROJECT_ID) throw fail('RESET_GCP_PROJECT_MISMATCH', 'GCP_PROJECT_ID tidak sesuai project KARTU STOCK.');
  const projectNumber = env('GCP_PROJECT_NUMBER');
  if (!/^\d{6,20}$/.test(projectNumber)) throw fail('RESET_GCP_PROJECT_NUMBER_INVALID', 'GCP_PROJECT_NUMBER belum valid.');
  if (env('GCP_WORKLOAD_IDENTITY_POOL_ID') !== POOL_ID || env('GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID') !== PROVIDER_ID) {
    throw fail('RESET_WIF_PROVIDER_INVALID', 'Workload Identity Pool/Provider tidak sesuai konfigurasi Production.');
  }
  const audience = `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}`;
  return {
    audience,
    impersonationUrl: `${IAM_CREDENTIALS_ROOT}/${EXECUTOR_SERVICE_ACCOUNT}:generateAccessToken`
  };
}

export function setCatalogResetTokenProviderForTests(provider) {
  if (process.env.NODE_ENV !== 'test' || typeof provider !== 'function') throw new Error('Test token provider hanya tersedia pada NODE_ENV=test.');
  testTokenProvider = provider;
}

export async function getCatalogResetAccessToken() {
  if (testTokenProvider) return await testTokenProvider();
  const config = readConfig();
  const key = `${config.audience}|${config.impersonationUrl}`;
  if (!cachedClient || cachedKey !== key) {
    const client = ExternalAccountClient.fromJSON({
      type: 'external_account',
      audience: config.audience,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      token_url: STS_TOKEN_URL,
      service_account_impersonation_url: config.impersonationUrl,
      subject_token_supplier: { getSubjectToken: () => getVercelOidcToken() }
    });
    if (!client) throw fail('RESET_WIF_CLIENT_INVALID', 'WIF client tidak dapat dibuat.');
    cachedClient = client;
    cachedKey = key;
  }
  try {
    const result = await cachedClient.getAccessToken();
    const token = String(result?.token || '').trim();
    if (!token) throw new Error('EMPTY_TOKEN');
    return token;
  } catch (error) {
    console.error('Catalog Reset WIF token exchange failed:', String(error?.message || 'WIF_ERROR').slice(0, 180));
    throw fail('RESET_WIF_TOKEN_EXCHANGE_FAILED', 'WIF gagal memperoleh akses Executor. Periksa IAM service account reset.');
  }
}
