#include <stddef.h>
#include <stdio.h>
#include <openxr/openxr.h>

int main(void) {
    printf("XrApplicationInfo %zu\n", sizeof(XrApplicationInfo));
    printf("XrInstanceCreateInfo %zu\n", sizeof(XrInstanceCreateInfo));
    printf("XrEventDataBuffer %zu\n", sizeof(XrEventDataBuffer));
    printf("XrInstanceCreateInfo.applicationInfo %zu\n",
           offsetof(XrInstanceCreateInfo, applicationInfo));
    printf("XrInstanceCreateInfo.enabledApiLayerNames %zu\n",
           offsetof(XrInstanceCreateInfo, enabledApiLayerNames));
    return 0;
}
