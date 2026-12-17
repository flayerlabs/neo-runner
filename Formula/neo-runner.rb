class NeoRunner < Formula
  desc "Connect your Mac to Neo so your AI crew runs locally on your own hardware"
  homepage "https://github.com/flayerlabs/neo-runner"
  url "https://github.com/flayerlabs/neo-runner.git", using: :git, tag: "v0.4.15"
  version "0.4.15"
  license "MIT"

  depends_on :macos
  depends_on "node"
  depends_on "tmux"

  def install
    # bin/ carries the bundled studio-team and studio-whip CLIs too. They stay in libexec/bin, off the global PATH:
    # the runner puts that folder on PATH for its agent panes only.
    libexec.install "bin", "lib", "package.json"
    # Homebrew's own node and tmux come first on PATH, so the "#!/usr/bin/env node" shebang resolves to them even
    # under launchd, whose default PATH has neither.
    (bin/"neo-runner").write_env_script libexec/"bin/neo-runner",
      PATH: "#{Formula["node"].opt_bin}:#{Formula["tmux"].opt_bin}:$PATH"
  end

  def caveats
    <<~EOS
      Pair this Mac once. Neo shows the exact command (Settings, Your hardware, Connect a machine):
        neo-runner pair --base <neo-url> --code <pair-code>

      Then keep it connected in the background (it starts again at login):
        brew services start neo-runner

      Check it with:
        neo-runner status

      Add more subscription seats (each signs in through your browser, and stays on this Mac):
        neo-runner seat add claude
        neo-runner seat list

      neo-runner never updates itself. To get a new version:
        brew upgrade neo-runner && brew services restart neo-runner

      If you used the older one-line installer, remove its LaunchAgent first so two runners do not share one token:
        launchctl bootout gui/$(id -u)/studio.neo.runner; rm -f ~/Library/LaunchAgents/studio.neo.runner.plist
    EOS
  end

  service do
    # caffeinate keeps the Mac awake while the runner is up, as the one-line installer did.
    run ["/usr/bin/caffeinate", "-is", opt_bin/"neo-runner", "run"]
    # Restart after a crash, but not after a clean exit: an unpaired Mac, or one unlinked in Neo, stops for good
    # instead of reconnecting every ten seconds.
    keep_alive successful_exit: false
    log_path var/"log/neo-runner.log"
    error_log_path var/"log/neo-runner.log"
    environment_variables PATH: "#{HOMEBREW_PREFIX}/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  end

  test do
    assert_match "0.4.15", shell_output("#{bin}/neo-runner --version")
    assert_predicate libexec/"bin/studio-team", :executable?
    assert_predicate libexec/"bin/studio-whip", :executable?
    refute_predicate bin/"studio-team", :exist?
  end
end
