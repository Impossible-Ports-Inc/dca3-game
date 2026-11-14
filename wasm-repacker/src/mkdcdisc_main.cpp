// mkdcdisc's main() is compiled as mkdcdisc_main (-Dmain=mkdcdisc_main), which makes it an
// ordinary C++ function. This gives the C shim (mkdcdisc_shim.c) a way to call it.
int mkdcdisc_main(int argc, char* argv[]);

extern "C" int mkdcdisc_main_c(int argc, char** argv) {
    return mkdcdisc_main(argc, argv);
}
