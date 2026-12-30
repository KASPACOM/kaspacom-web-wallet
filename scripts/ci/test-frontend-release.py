import importlib.util
import unittest
import yaml
from pathlib import Path
spec = importlib.util.spec_from_file_location("updater", Path(__file__).with_name("update-frontend-image.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.doc = {"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"stage-frontends","namespace":"kaspa"},"spec":{"replicas":2,"template":{"spec":{"containers":[{"name":"frontend","image":"aggregate@sha256:"+"c"*64}],"initContainers":[{"name":m.CONTAINER,"image":m.IMAGE+"@sha256:"+"a"*64},{"name":"other-assets","image":"other@sha256:"+"d"*64}]}}}}
    def render(self): return yaml.safe_dump(self.doc, sort_keys=False)
    def test_scoped_update(self):
        got=yaml.safe_load(m.update(self.render(), "sha256:"+"b"*64))
        self.doc["spec"]["template"]["spec"]["initContainers"][0]["image"]=m.IMAGE+"@sha256:"+"b"*64
        self.assertEqual(got,self.doc)
    def test_idempotent(self): self.assertEqual(m.update(self.render(),"sha256:"+"a"*64),self.render())
    def test_bad_digest(self):
        for digest in ["latest","sha256:abc","sha256:"+"B"*64, "sha256:"+"a"*64+"\n"]:
            with self.subTest(digest=digest), self.assertRaises(ValueError): m.update(self.render(),digest)
    def test_wrong_target(self):
        self.doc["metadata"]["name"]="other"
        with self.assertRaises(ValueError): m.update(self.render(),"sha256:"+"b"*64)
    def test_wrong_namespace(self):
        self.doc["metadata"]["namespace"]="other"
        with self.assertRaises(ValueError): m.update(self.render(),"sha256:"+"b"*64)
    def test_missing_container(self):
        self.doc["spec"]["template"]["spec"]["initContainers"][0]["name"]="wrong"
        with self.assertRaises(ValueError): m.update(self.render(),"sha256:"+"b"*64)
    def test_duplicate_container(self):
        self.doc["spec"]["template"]["spec"]["initContainers"].append(self.doc["spec"]["template"]["spec"]["initContainers"][0].copy())
        with self.assertRaises(ValueError): m.update(self.render(),"sha256:"+"b"*64)
    def test_wrong_registry(self):
        self.doc["spec"]["template"]["spec"]["initContainers"][0]["image"]="untrusted@sha256:"+"a"*64
        with self.assertRaises(ValueError): m.update(self.render(),"sha256:"+"b"*64)
    def test_duplicate_image_elsewhere(self):
        self.doc["spec"]["template"]["spec"]["containers"][0]["image"]=m.IMAGE+"@sha256:"+"a"*64
        result=yaml.safe_load(m.update(self.render(),"sha256:"+"b"*64))
        self.assertEqual(result["spec"]["template"]["spec"]["containers"],self.doc["spec"]["template"]["spec"]["containers"])
    def test_quoted_and_commented_images(self):
        old=m.IMAGE+"@sha256:"+"a"*64
        for quote in ["'", '"', ""]:
            with self.subTest(quote=quote):
                content=self.render().replace("image: "+old,"image: "+quote+old+quote+" # pinned")
                result=m.update(content,"sha256:"+"b"*64)
                self.assertIn("image: "+quote+m.IMAGE+"@sha256:"+"b"*64+quote+" # pinned",result)
    def test_image_first(self):
        content=yaml.safe_dump(self.doc,sort_keys=True)
        self.assertIn("- image:",content)
        self.assertEqual(yaml.safe_load(m.update(content,"sha256:"+"b"*64))["spec"]["template"]["spec"]["initContainers"][0]["image"],m.IMAGE+"@sha256:"+"b"*64)


class BuildRoutingTests(unittest.TestCase):
    def test_build_routing(self):
        import os
        import subprocess
        import tempfile
        root=Path(__file__).resolve().parents[2]
        workflow=yaml.load((root/'.github/workflows/publish-gcp.yml').read_text(),Loader=yaml.BaseLoader)
        script=next(step['run'] for step in workflow['jobs']['publish']['steps'] if step.get('name')=='Build branch assets')
        cases=[('refs/heads/main','false',True,'prod'),('refs/heads/develop','false',True,'dev'),('refs/heads/develop','true',True,'prod'),('refs/heads/feature','true',False,None),('refs/tags/main','true',False,None)]
        for ref,candidate,allowed,suffix in cases:
            with self.subTest(ref=ref,candidate=candidate), tempfile.TemporaryDirectory() as tmp:
                folder=Path(tmp)
                for name in ['npm','node','npx']:
                    executable=folder/name
                    executable.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$COMMAND_LOG"\n')
                    executable.chmod(0o755)
                out=folder/'github-env';log=folder/'commands'
                env=dict(os.environ,PATH=str(folder)+os.pathsep+os.environ['PATH'],GITHUB_REF=ref,GITHUB_REF_NAME=ref.rsplit('/',1)[1],PRODUCTION_CANDIDATE=candidate,GITHUB_ENV=str(out),GAR_ROOT='registry',COMMAND_LOG=str(log))
                result=subprocess.run(['bash','-e','-o','pipefail','-c',script],cwd=folder,env=env,capture_output=True,text=True)
                self.assertEqual(result.returncode,0 if allowed else 1,result.stderr)
                if allowed:
                    self.assertTrue(out.read_text().strip().endswith('-'+suffix))
                    self.assertTrue(log.is_file())
                else:
                    self.assertFalse(log.exists())
                    self.assertFalse(out.exists())


class DeployShellTests(unittest.TestCase):
    def test_unchanged_release_advances_gitops(self):
        self.run_release(same_digest=True)

    def test_release_and_retry(self):
        self.run_release(reject_once=True)

    def test_stale_main_skips(self):
        self.run_release(stale=True)

    def test_non_main_rejected(self):
        self.run_release(non_main=True)

    def run_release(self, reject_once=False, stale=False, non_main=False, same_digest=False):
        import os
        import shutil
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def git(*args, cwd=root):
                return subprocess.check_output(['git', *args], cwd=cwd, stderr=subprocess.DEVNULL, text=True).strip()
            source = root / 'source'
            source.mkdir()
            git('init', '-b', 'main', cwd=source)
            git('config', 'user.email', 'test@example.invalid', cwd=source)
            git('config', 'user.name', 'test', cwd=source)
            (source/'source.txt').write_text('release')
            git('add', '.', cwd=source)
            git('commit', '-m', 'source', cwd=source)
            revision = git('rev-parse', 'HEAD', cwd=source)
            git('remote', 'add', 'origin', str(source), cwd=source)
            script_dir=source/'scripts/ci'
            script_dir.mkdir(parents=True)
            for name in ['deploy-frontend.sh','update-frontend-image.py']:
                shutil.copyfile(Path(__file__).with_name(name),script_dir/name)
            remote=root/'remote.git'
            git('init','--bare',str(remote))
            git('clone',str(remote),str(source/'gitops'))
            checkout=source/'gitops'
            git('checkout','-b','feat/gcp-staging-20261225',cwd=checkout)
            git('config','user.email','test@example.invalid',cwd=checkout)
            git('config','user.name','test',cwd=checkout)
            fixture=ReleaseTests();fixture.setUp()
            if same_digest:
                fixture.doc["spec"]["template"]["spec"]["initContainers"][0]["image"]=m.IMAGE+"@sha256:"+"b"*64
            manifest=checkout/m.MANIFEST
            manifest.parent.mkdir(parents=True)
            manifest.write_text(fixture.render())
            git('add','.',cwd=checkout);git('commit','-m','initial',cwd=checkout)
            git('push','origin','HEAD',cwd=checkout)
            before=git('rev-parse','HEAD',cwd=checkout)
            if reject_once:
                hook=remote/'hooks/pre-receive'
                hook.write_text('#!/bin/sh\nif [ ! -f "'+str(root/'rejected')+'" ]; then touch "'+str(root/'rejected')+'"; exit 1; fi\n')
                hook.chmod(0o755)
            env=dict(os.environ,GITHUB_REF='refs/heads/develop' if non_main else 'refs/heads/main',GITHUB_SHA='0'*40 if stale else revision,DIGEST='sha256:'+'b'*64,GITHUB_STEP_SUMMARY=str(root/'summary'))
            result=subprocess.run(['bash','scripts/ci/deploy-frontend.sh'],cwd=source,env=env,text=True,capture_output=True)
            self.assertEqual(result.returncode,1 if non_main else 0,result.stderr)
            head=git('rev-parse','refs/heads/feat/gcp-staging-20261225',cwd=remote)
            if stale or non_main:
                self.assertEqual(head,before)
            else:
                self.assertNotEqual(head,before)
                content=git('show',head+':'+m.MANIFEST,cwd=remote)
                self.assertEqual(yaml.safe_load(content),yaml.safe_load(m.update(fixture.render(),env['DIGEST'])))
                if reject_once:self.assertTrue((root/'rejected').exists())

if __name__ == "__main__": unittest.main()
