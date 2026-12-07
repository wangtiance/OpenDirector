"""Select checks from the whole PR, merge group or push; fail closed on unknowns."""
import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess


ROOT_DOCUMENTS = {'README.md', 'README.zh-CN.md', 'CONTRIBUTING.md', 'CHANGELOG.md'}
DOCUMENT_SUFFIXES = {'.md', '.png', '.jpg', '.jpeg', '.gif', '.webp'}
DESKTOP_INPUT_DIRS = (
    'apps/', 'packages/', 'src/', 'public/', 'scripts/', '.github/actions/',
    'tests/fixtures/timeline-text/',
)
DESKTOP_INPUT_FILES = {
    '.github/workflows/ci.yml', '.github/workflows/release-checks.yml',
    '.github/workflows/desktop-release.yml', '.github/workflows/desktop-installers.yml',
    '.nvmrc', '.npmrc', 'MANIFEST.in', 'build_backend.py', 'index.html',
    'package.json', 'package-lock.json', 'pyproject.toml', 'requirements.txt',
    'setup.py', 'vite.config.ts', 'tsconfig.json',
}
TARGETED_BROWSER_PATHS = {
    'model-settings': (
        'src/canvas/Model', 'src/canvas/ProviderPicker', 'src/canvas/model',
        'src/canvas/provider', 'src/canvas/settings.css', 'src/backend/model',
        'src/i18n/messages/en-US/settings.ts', 'src/i18n/messages/zh-CN/settings.ts',
        'apps/api/src/opendirector_api/models.py',
        'packages/core/src/opendirector/infrastructure/model_configs.py',
        'packages/core/src/opendirector/domain/kling_models.py',
        'packages/core/src/opendirector/integrations/kling_video.py',
        'tests/browser/kling_video.mjs', 'tests/browser/provider_settings.mjs',
    ),
    'workspace-upload': (
        'src/canvas/CanvasWorkspace.tsx', 'src/canvas/workspace',
        'src/canvas/assistant-workspace.css', 'src/canvas/uploadPolicy.ts',
        'src/canvas/useReferenceUploads.tsx', 'src/backend/referenceUploads.ts',
        'src/backend/workspace.ts', 'apps/api/src/opendirector_api/creation.py',
        'packages/core/src/opendirector/infrastructure/creation_uploads.py',
        'tests/browser/workspace_modes.mjs',
    ),
}
TARGETED_BROWSER_SHARED = (
    'tests/browser/creation_server', 'tests/browser/canvas_creation.mjs',
    'tests/browser/engine.mjs', 'tests/browser/model_picker.mjs', 'tests/browser/manifest.json',
    '.github/workflows/ci.yml', '.github/workflows/release-checks.yml', 'scripts/ci/select_checks.py',
    '.nvmrc', 'package.json', 'package-lock.json', 'requirements.txt', 'vite.config.ts',
    'scripts/run-targeted-browser.mjs', 'scripts/check-browser-manifest.mjs',
)
REASONS = {
    'docs_only': 'Documentation only; heavy checks skipped / 纯文档，跳过重检查',
    'non_documentation': 'Code, configuration or other inputs changed / 代码、配置或其他输入有变更',
    'comparison_unavailable': 'Diff could not be proven; run full checks / 无法确认差异，运行完整检查',
    'empty_diff': 'Empty diff; run full checks / 差异为空，运行完整检查',
    'event_requires_full': 'This event requires full checks / 本事件要求完整检查',
    'plugin_changed': 'Plugin or its check inputs changed / 插件或其检查输入有变更',
    'plugin_unchanged': 'No plugin check inputs changed; tests skipped / 插件检查输入未变，跳过测试',
}


def documentation(path):
    if path in ROOT_DOCUMENTS:
        return True
    if not path.startswith('docs/') or '\\' in path or any(part in {'', '.', '..'} for part in path.split('/')):
        return False
    return PurePosixPath(path).suffix.lower() in DOCUMENT_SUFFIXES


def changed_paths(event, base, *, head=None, repository=None):
    """Return all changed paths, or None when the range cannot be proven."""
    if not re.fullmatch(r'[0-9a-f]{40}', base or ''):
        return None
    try:
        if event == 'merge_group':
            if not re.fullmatch(r'[0-9a-f]{40}', head or ''):
                return None
            actual = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repository,
                                            stderr=subprocess.DEVNULL, timeout=30).decode().strip()
            if actual != head:
                return None
            subprocess.check_output(['git', 'merge-base', '--is-ancestor', base, head],
                                    cwd=repository, stderr=subprocess.DEVNULL, timeout=30)
        # PRs use the merge base; queues use the event's base through the entire
        # synthetic head, including preceding PRs. Keep both sides of renames.
        comparison = base + ('...HEAD' if event == 'pull_request' else '..HEAD')
        diff = subprocess.check_output(
            ['git', 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', comparison, '--'],
            cwd=repository, stderr=subprocess.DEVNULL, timeout=30,
        )
        if diff and not diff.endswith(b'\0'):
            return None
        return diff.decode('utf-8').rstrip('\0').split('\0') if diff else []
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None


def targeted_browser(event, paths):
    if event not in {'pull_request', 'merge_group'}:
        return []
    if not paths or any(path.startswith(TARGETED_BROWSER_SHARED) for path in paths):
        return list(TARGETED_BROWSER_PATHS)
    return [group for group, prefixes in TARGETED_BROWSER_PATHS.items()
            if any(path.startswith(prefixes) for path in paths)]


def select(event, base, *, head=None, repository=None):
    result = {'run-heavy': 'true', 'run-desktop': 'true',
              'scope-reason': 'event_requires_full', 'changed-files': '0',
              'targeted-browser': ' '.join(targeted_browser(event, None))}
    if event not in {'pull_request', 'merge_group', 'push'}:
        return result
    result['scope-reason'] = 'comparison_unavailable'
    paths = changed_paths(event, base, head=head, repository=repository)
    if paths is None:
        return result
    result['targeted-browser'] = ' '.join(targeted_browser(event, paths))
    result['changed-files'] = str(len(paths))
    if not paths:
        result['scope-reason'] = 'empty_diff'
    else:
        if not any(path.startswith(DESKTOP_INPUT_DIRS) or path in DESKTOP_INPUT_FILES for path in paths):
            result['run-desktop'] = 'false'
        if event != 'push' and all(documentation(path) for path in paths):
            result.update({'run-heavy': 'false', 'scope-reason': 'docs_only'})
        else:
            result['scope-reason'] = 'event_requires_full' if event == 'push' else 'non_documentation'
    return result


def select_dsh(event, base, *, head=None, repository=None):
    result = {'run-dsh': 'true', 'scope-reason': 'event_requires_full', 'changed-files': '0'}
    if event not in {'pull_request', 'merge_group', 'push'}:
        return result
    paths = changed_paths(event, base, head=head, repository=repository)
    if paths is None:
        result['scope-reason'] = 'comparison_unavailable'
    elif not paths:
        result['scope-reason'] = 'empty_diff'
    else:
        result['changed-files'] = str(len(paths))
        relevant = any(path.startswith('plugins/deepseek-harness/') or path in {
            '.github/workflows/dsh-plugin.yml', '.nvmrc', 'scripts/ci/select_checks.py',
        } for path in paths)
        result.update({'run-dsh': 'true' if relevant else 'false',
                       'scope-reason': 'plugin_changed' if relevant else 'plugin_unchanged'})
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dsh', action='store_true', help='Select plugin checks / 判断插件检查范围')
    args = parser.parse_args()
    event = os.environ.get('GITHUB_EVENT_NAME')
    base = os.environ.get({'merge_group': 'MERGE_GROUP_BASE_SHA', 'push': 'PUSH_BASE_SHA'}.get(event, 'PR_BASE_SHA'))
    selector = select_dsh if args.dsh else select
    result = selector(event, base, head=os.environ.get('GITHUB_SHA'))
    print(json.dumps(result))
    if path := os.environ.get('GITHUB_OUTPUT'):
        with Path(path).open('a', encoding='utf-8') as output:
            output.writelines(f'{key}={value}\n' for key, value in result.items())
    if path := os.environ.get('GITHUB_STEP_SUMMARY'):
        with Path(path).open('a', encoding='utf-8') as output:
            output.write('## Check scope / 检查范围\n\n' + REASONS[result['scope-reason']]
                         + '\n\nChanged paths / 变更路径数: ' + result['changed-files'] + '\n')
            if 'targeted-browser' in result:
                output.write('\nTargeted browser checks / 定向浏览器检查: '
                             + (result['targeted-browser'] or 'none') + '\n')


if __name__ == '__main__':
    main()
