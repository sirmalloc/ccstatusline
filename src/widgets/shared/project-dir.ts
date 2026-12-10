import type { RenderContext } from '../../types/RenderContext';

// The directory the Claude Code session started in. Unlike `cwd`, it does not
// follow the session when it changes directory.
export function getProjectDir(context: RenderContext): string | undefined {
    const projectDir = context.data?.workspace?.project_dir;
    return typeof projectDir === 'string' && projectDir.trim().length > 0 ? projectDir : undefined;
}

// The same context with every working-directory field pointing at projectDir,
// so a cwd-based widget renders for the project directory instead.
export function withProjectDir(context: RenderContext, projectDir: string): RenderContext {
    return {
        ...context,
        data: {
            ...context.data,
            cwd: projectDir,
            workspace: {
                ...context.data?.workspace,
                current_dir: projectDir,
                project_dir: projectDir
            }
        }
    };
}
