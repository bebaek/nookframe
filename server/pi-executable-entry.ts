// RpcClient launches `node <cliPath>`. Replace that process with the user's Pi
// executable so official shell launchers retain their environment setup, while
// the RPC client's PID, pipes and confirmed-stop semantics stay authoritative.
// A spawn/forwarding wrapper would leave Pi alive if the wrapper were SIGKILLed.
const executable = process.env.NOOKFRAME_PI_EXECUTABLE;
if (!executable || typeof process.execve !== 'function') throw new Error('Pi executable bridge requires NOOKFRAME_PI_EXECUTABLE and Node.js 24+ on POSIX');
const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
delete env.NOOKFRAME_PI_EXECUTABLE;
const guardParent = env.NOOKFRAME_PI_GUARD_PARENT;
delete env.NOOKFRAME_PI_GUARD_PARENT;
if (guardParent !== undefined) {
  // Set Linux PR_SET_PDEATHSIG in the RPC PID before execing the installed
  // launcher. Check ppid after prctl to close the parent-death race.
  if (process.platform !== 'linux' || !/^\d+$/.test(guardParent)) throw new Error('Invalid native job guard');
  const guard = 'import ctypes,os,signal,sys\nif ctypes.CDLL(None).prctl(1,signal.SIGKILL,0,0,0) != 0 or os.getppid() != int(sys.argv[1]): sys.exit(1)\nos.execv(sys.argv[2],sys.argv[2:])';
  process.execve('/usr/bin/python3', ['python3', '-I', '-c', guard, guardParent, executable, ...process.argv.slice(2)], env);
}
process.execve(executable, [executable, ...process.argv.slice(2)], env);
