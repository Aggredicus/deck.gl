"""Compact Field Atlas handoff. Run from the repository root with Python 3."""
import argparse
import subprocess
import sys


def git(*args):
    return subprocess.check_output(['git', *args], text=True).rstrip('\n')


def remote(branch):
    rows = git('ls-remote', '--heads', 'origin', 'refs/heads/' + branch)
    return rows.split()[0] if rows else ''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--push', action='store_true', help='Publish existing atlas/* commits')
    args = parser.parse_args()
    branch = git('branch', '--show-current')
    head = git('rev-parse', 'HEAD')
    print(branch or 'detached', head[:12])
    changes = git('status', '--porcelain', '--', ':(top)photogrammetry').splitlines()
    print('Local app changes:', len(changes))
    for row in changes[:6]:
        print(row[:140])
    for row in git('log', '-3', '--format=%h %s', '--', ':(top)photogrammetry').splitlines():
        print(row[:140])
    if not branch:
        sys.exit('Choose a branch before comparing with origin.')
    if args.push:
        if not branch.startswith('atlas/'):
            sys.exit('Publish only from atlas/* branches.')
        destination = git('remote', 'get-url', '--push', '--all', 'origin')
        if '\n' in destination or destination != git('remote', 'get-url', 'origin'):
            sys.exit('Check differing push and fetch destinations manually.')
        git('push', 'origin', head + ':refs/heads/' + branch)
    tip = remote(branch)
    print('Origin:', tip[:12] or 'branch missing')
    if tip != head:
        sys.exit('Branch tips differ. Inspect before resuming.')
    print('Committed HEAD verified on origin. Working changes remain local.')


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError:
        sys.exit('Git failed. Remote state unverified.')
