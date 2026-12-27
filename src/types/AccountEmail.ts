// `organizationType` is organization_type from /api/oauth/profile (e.g.
// claude_max), or null when the profile response does not name a plan.
export type AccountEmailResult
    = | {
        status: 'available';
        email: string;
        organizationType: string | null;
    }
    | { status: 'no-credentials' }
    | { status: 'unavailable' };
