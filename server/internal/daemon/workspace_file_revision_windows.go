package daemon

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

func workspaceFileChangeIdentity(file *os.File, _ os.FileInfo) (string, bool) {
	handle := windows.Handle(file.Fd())
	var fileInfo windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &fileInfo); err != nil {
		return "", false
	}
	var basic struct {
		CreationTime, LastAccessTime, LastWriteTime, ChangeTime int64
		FileAttributes, Padding                                 uint32
	}
	if err := windows.GetFileInformationByHandleEx(handle, windows.FileBasicInfo, (*byte)(unsafe.Pointer(&basic)), uint32(unsafe.Sizeof(basic))); err != nil {
		return fmt.Sprintf("%d:%d:%d:%d:%d", fileInfo.VolumeSerialNumber, fileInfo.FileIndexHigh, fileInfo.FileIndexLow, fileInfo.CreationTime.HighDateTime, fileInfo.CreationTime.LowDateTime), false
	}
	return fmt.Sprintf("%d:%d:%d:%d", fileInfo.VolumeSerialNumber, fileInfo.FileIndexHigh, fileInfo.FileIndexLow, basic.ChangeTime), basic.ChangeTime != 0
}
