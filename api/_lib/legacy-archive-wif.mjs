import { getVercelOidcToken } from '@vercel/oidc';
import { ExternalAccountClient } from 'google-auth-library';

const PROJECT_ID = 'kartustock-8c988';
const EXPECTED_POOL_ID = 'vercel-legacy-archive';
const EXPECTED_PROVIDER_ID = 'vercel-production';
const EXPECTED_SERVICE_ACCOUNT = `ks-legacy-archive-reader@${PROJECT_ID}.iam.gserviceaccount.com`;
const STS_TOKEN_URL = 'https://sts.googleapis.com/v1/token';
const IAM_CREDENTIALS_ROOT = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts';

let cachedClient = null;
let cachedConfigKey = '';
let testAccessTokenProvider = null;

function getEnv(name) {
  return String(process.env[name] || '').trim();
}

function fail(code, message) {
  const error = new Error(message);
  error.status = 503;
  error.code = code;
  return error;
}

function readWifConfig() {
  const projectId = getEnv('GCP_PROJECT_ID');
  const projectNumber = getEnv('GCP_PROJECT_NUMBER');
  const serviceAccountEmail = getEnv('GCP_SERVICE_ACCOUNT_EMAIL');
  const poolId = getEnv('GCP_WORKLOAD_IDENTITY_POOL_ID');
  const providerId = getEnv('GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID');

  if (projectId !== PROJECT_ID) {
    throw fail('LEGACY_ARCHIVE_GCP_PROJECT_MISMATCH', `GCP_PROJECT_ID harus ${PROJECT_ID}.`);
  }
  if (!/^\d{6,20}$/.test(projectNumber)) {
    throw fail('LEGACY_ARCHIVE_WIF_PROJECT_NUMBER_INVALID', 'GCP_PROJECT_NUMBER belum dikonfigurasi atau tidak valid.');
  }
  if (poolId !== EXPECTED_POOL_ID || providerId !== EXPECTED_PROVIDER_ID) {
    throw fail('LEGACY_ARCHIVE_WIF_PROVIDER_INVALID', 'Workload Identity Pool/Provider harus menggunakan ID yang dipatok untuk Legacy Archive.');
  }
  if (serviceAccountEmail !== EXPECTED_SERVICE_ACCOUNT) {
    throw fail('LEGACY_ARCHIVE_WIF_SERVICE_ACCOUNT_INVALID', `GCP_SERVICE_ACCOUNT_EMAIL harus ${EXPECTED_SERVICE_ACCOUNT}.`);
  }

  const audience = `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${poolId}/providers/${providerId}`;
  const impersonationUrl = `${IAM_CREDENTIALS_ROOT}/${serviceAccountEmail}:generateAccessToken`;
  return { projectId, projectNumber, serviceAccountEmail, poolId, providerId, audience, impersonationUrl };
}

export function setLegacyArchiveTokenProviderForTests(provider) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Test token provider hanya boleh diaktifkan pada NODE_ENV=test.');
  }
  if (typeof provider !== 'function') throw new TypeError('Test token provider harus berupa function.');
  testAccessTokenProvider = provider;
}

export async function getLegacyArchiveFirestoreAccessToken() {
  if (testAccessTokenProvider) return await testAccessTokenProvider();

  const config = readWifConfig();
  const configKey = `${config.audience}|${config.serviceAccountEmail}`;
  if (!cachedClient || cachedConfigKey !== configKey) {
    const authClient = ExternalAccountClient.fromJSON({
      type: 'external_account',
      audience: config.audience,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      token_url: STS_TOKEN_URL,
      service_account_impersonation_url: config.impersonationUrl,
      subject_token_supplier: {
        getSubjectToken: () => getVercelOidcToken()
      }
    });
    if (!authClient) {
      throw fail('LEGACY_ARCHIVE_WIF_CLIENT_INVALID', 'Google External Account Client gagal dibuat.');
    }
    cachedClient = authClient;
    cachedConfigKey = configKey;
  }

  let tokenInfo;
  try {
    tokenInfo = await cachedClient.getAccessToken();
  } catch (error) {
    console.error('Legacy Archive WIF token exchange failed:', String(error?.message || 'WIF_ERROR').slice(0, 200));
    throw fail('LEGACY_ARCHIVE_WIF_TOKEN_EXCHANGE_FAILED', 'Vercel OIDC gagal memperoleh akses Firestore. Periksa Workload Identity Federation dan IAM.');
  }
  const token = String(tokenInfo?.token || '').trim();
  if (!token) throw fail('LEGACY_ARCHIVE_WIF_TOKEN_EMPTY', 'Google tidak mengembalikan access token Firestore.');
  return token;
}
